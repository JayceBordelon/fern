use anyhow::{Context, Result, bail};
use base64::{Engine, engine::general_purpose::STANDARD};
use chrono::{DateTime, NaiveDate, SecondsFormat, Utc};
use flate2::{Compression, write::GzEncoder};
use serde_json::{Map, Value, json};
use sha1::{Digest, Sha1};
use std::{
    collections::BTreeSet,
    future::Future,
    io::{self, Write},
    path::{Path, PathBuf},
    pin::Pin,
    process::Stdio,
    time::Duration,
};
use tokio::{fs, io::AsyncReadExt, process::Command, time::timeout};
use tokio_util::sync::CancellationToken;
use url::Url;

const FAILURE_NAMESPACE: [u8; 16] = [
    0x9f, 0x3a, 0x6d, 0x10, 0x4b, 0x2c, 0x4e, 0x8f, 0x9a, 0x1b, 0x2c, 0x3d, 0x4e, 0x5f, 0x6a, 0x05,
];
const MAX_DOING_BYTES: usize = 4096;
const MAX_OUTPUT_BYTES: usize = 65_536;
const SNAP_MAX_FILES: usize = 200;
const SNAP_MAX_FILE_BYTES: usize = 32 * 1024;
const SNAP_MAX_TOTAL_BYTES: usize = 512 * 1024;
const GIT_TIMEOUT: Duration = Duration::from_secs(30);
/// A checkout writes every file and runs the filters and hooks of the repository, such as Git LFS.
const CHECKOUT_TIMEOUT: Duration = Duration::from_secs(600);
const GIT_OUTPUT_LIMIT: usize = 64 * 1024;
const SHA_HEX_LEN: usize = 40;

pub(crate) const TASKS: &[&str] = &[
    "explore",
    "research",
    "implement",
    "implement_hard",
    "review",
    "long_horizon",
    "quick",
];
const ERROR_CODES: &[&str] = &[
    "permission_denied",
    "missing_dependency",
    "invalid_arguments",
    "test_failed",
    "rate_limited",
    "context_exhausted",
    "timeout",
    "provider_error",
    "unknown",
];

/// RFC 4122 UUID v5 in lowercase hexadecimal.
pub fn failure_uuid(run: &str, worker: &str) -> String {
    let mut hasher = Sha1::new();
    hasher.update(FAILURE_NAMESPACE);
    hasher.update(format!("{run}/{worker}").as_bytes());
    let digest = hasher.finalize();
    let mut bytes = [0u8; 16];
    bytes.copy_from_slice(&digest[..16]);
    bytes[6] = (bytes[6] & 0x0f) | 0x50;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        bytes[0],
        bytes[1],
        bytes[2],
        bytes[3],
        bytes[4],
        bytes[5],
        bytes[6],
        bytes[7],
        bytes[8],
        bytes[9],
        bytes[10],
        bytes[11],
        bytes[12],
        bytes[13],
        bytes[14],
        bytes[15]
    )
}

/// Catalog IDs include the `agy:` prefix only for Antigravity Claude models.
pub fn catalog_model_id(harness: &str, model: &str) -> String {
    if matches!(harness, "agy" | "antigravity") && model.starts_with("claude-") {
        format!("agy:{model}")
    } else {
        model.to_owned()
    }
}

/// Returns the validated HEAD SHA and normalized origin URL for a Git workspace.
pub async fn inspect_git(cwd: &str) -> (Option<String>, Option<String>) {
    let (base_sha, remote) = tokio::join!(head(cwd), git(cwd, &["remote", "get-url", "origin"]));
    let base_sha = base_sha.ok();
    let repo = remote.ok().and_then(|remote| normalize_remote(&remote));
    (base_sha, repo)
}

/// Stage and commit the worker workspace, returning the resulting HEAD SHA.
pub async fn commit(cwd: &str, message: &str) -> Result<String> {
    let inside = git(cwd, &["rev-parse", "--is-inside-work-tree"]).await.ok();
    if inside.as_deref() != Some("true") {
        bail!("Worker workspace is outside a Git working tree.");
    }
    git(cwd, &["add", "-A"]).await?;
    git(cwd, &["commit", "-m", message]).await?;
    head(cwd).await
}

/// Snapshot bounded text files, returning a JSON object keyed by workspace-relative path.
pub async fn snapshot_files(cwd: &str) -> Result<Value> {
    let root = Path::new(cwd);
    let mut files = Map::new();
    let mut total = 0usize;
    walk_snapshot(root, root, &mut files, &mut total).await;
    Ok(Value::Object(files))
}

/// Build a hosted failure record from a failure snapshot.
pub async fn build_failure(input: &Value) -> Result<Value> {
    let id = required_str(input, "id")?;
    let cwd = required_str(input, "cwd")?;
    let at = required_i64(input, "at")?;
    let occurred_at = DateTime::<Utc>::from_timestamp_millis(at)
        .context("CaptureInput.at is outside the supported date range")?
        .to_rfc3339_opts(SecondsFormat::Millis, true);
    let source = input
        .get("source")
        .and_then(Value::as_object)
        .context("CaptureInput.source must be an object")?;

    let prompt_text = required_str(input, "prompt")?;
    let prompt = if prompt_text.is_empty() {
        Value::Null
    } else {
        Value::String(gzip_base64(prompt_text)?)
    };
    let explanation = input
        .get("explanation")
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .map_or(Value::Null, |value| Value::String(value.to_owned()));

    let mut repo = Value::Null;
    let mut base_sha = Value::Null;
    let mut head_sha = Value::Null;
    let mut output = Value::Null;
    if let (Some(repo_input), Some(base_input)) = (
        input.get("repo").filter(|value| !value.is_null()),
        input.get("base_sha").filter(|value| !value.is_null()),
    ) {
        repo = repo_input.clone();
        base_sha = base_input.clone();
        head_sha = match input.get("head_sha") {
            Some(value) if !value.is_null() => value.clone(),
            _ => Value::String(capture_head_sha(cwd, id).await?),
        };
    } else {
        let diff = match input.get("beforeFiles") {
            Some(value) if !value.is_null() => diff_files(cwd, value).await?,
            _ => String::new(),
        };
        let mut parts = Vec::new();
        let reply = input.get("reply").and_then(Value::as_str).unwrap_or("");
        let error = input.get("error").and_then(Value::as_str).unwrap_or("");
        if !reply.is_empty() {
            parts.push(reply.to_owned());
        } else if !error.is_empty() {
            parts.push(error.to_owned());
        }
        if !diff.is_empty() {
            parts.push(format!("--- files ---\n{diff}"));
        }
        output = Value::String(gzip_output(&parts.join("\n\n"))?);
    }

    Ok(json!({
        "id": id,
        "occurred_at": occurred_at,
        "harness": source.get("harness").cloned().unwrap_or(Value::Null),
        "harness_version": source.get("harness_version").cloned().unwrap_or(Value::Null),
        "model": source.get("model").cloned().unwrap_or(Value::Null),
        "effort": source.get("effort").cloned().unwrap_or(Value::Null),
        "role": required_str(input, "role")?,
        "task": required_str(input, "title")?,
        "task_type": required_str(input, "task")?,
        "prompt": prompt,
        "doing": input.get("doing").context("CaptureInput.doing is required")?,
        "blame": required_str(input, "blame")?,
        "detected_by": required_str(input, "detected_by")?,
        "kind": required_str(input, "kind")?,
        "explanation": explanation,
        "repo": repo,
        "base_sha": base_sha,
        "head_sha": head_sha,
        "output": output,
    }))
}

/// Maps a hosted failure row to the router's failure shape.
pub fn to_router_failure(row: &Value) -> Option<Value> {
    let blame = row.get("blame")?.as_str()?;
    if blame != "worker" && blame != "orchestrator" {
        return None;
    }
    // Up to 1.0.2 an agent that somebody stopped was shared like one that failed, always with this
    // text. A failed agent has a reason of its own.
    if row["detected_by"] == "worker_failed" && row["explanation"] == "worker stopped" {
        return None;
    }
    let at = parse_date_ms(row.get("occurred_at")?.as_str()?)?;
    let task = row.get("task_type")?.as_str()?;
    if !TASKS.contains(&task) {
        return None;
    }
    let harness = row.get("harness").and_then(Value::as_str).unwrap_or("");
    let model = row
        .get("model")
        .and_then(Value::as_str)
        .filter(|model| !model.trim().is_empty())
        .map(|model| catalog_model_id(harness, model));
    if model.is_none() && blame == "worker" {
        return None;
    }

    let mut failure = json!({
        "model": model.unwrap_or_else(|| "model not reported".to_owned()),
        "task": task,
        "at": at,
        "blame": blame,
        "cause": row["kind"],
    });
    if row.get("kind").and_then(Value::as_str) == Some("too_costly")
        && row.get("detected_by").and_then(Value::as_str) == Some("worker_failed")
    {
        let quota_until = row
            .get("quota_reset_at")
            .and_then(Value::as_str)
            .and_then(parse_date_ms)
            .map_or(Value::Null, |timestamp| json!(timestamp));
        failure["quotaUntil"] = quota_until;
    }
    Some(failure)
}

/// Builds compact doing steps, keeping the newest events that fit the JSON-size limit.
pub fn build_doing(start_ms: i64, events: &[Value]) -> Value {
    let mut steps = Vec::new();
    let mut harness_version = None;
    let mut bytes = 2usize;

    for event in events {
        if harness_version.is_none()
            && let Some(version) = event
                .get("harness_version")
                .and_then(Value::as_str)
                .filter(|version| is_ident(version))
        {
            harness_version = Some(version.to_owned());
        }

        let mut step = Map::new();
        if let Some(kind) = event.get("kind") {
            step.insert("kind".to_owned(), kind.clone());
        }
        let ts_ms = event.get("ts_ms").and_then(number_as_f64).unwrap_or(0.0);
        let ms = (ts_ms - start_ms as f64).clamp(0.0, 2_147_483_647.0);
        let ms = if ms.fract() == 0.0 {
            json!(ms as i64)
        } else {
            json!(ms)
        };
        step.insert("ms".to_owned(), ms);
        if let Some(duration_ms) = event.get("duration_ms") {
            step.insert("duration_ms".to_owned(), duration_ms.clone());
        }

        let kind_is_tool = event.get("kind").and_then(Value::as_str) == Some("tool");
        if kind_is_tool
            && let Some(tool) = event
                .get("tool")
                .and_then(Value::as_str)
                .filter(|tool| is_tool_name(tool))
        {
            step.insert("tool".to_owned(), Value::String(tool.to_owned()));
        }

        let outcome = match event.get("ok").and_then(number_as_f64) {
            Some(1.0) => Some("ok"),
            Some(0.0) => Some("failed"),
            _ => None,
        };
        if let Some(outcome) = outcome {
            step.insert("outcome".to_owned(), Value::String(outcome.to_owned()));
            if outcome == "failed"
                && let Some(code) = event
                    .get("error_code")
                    .and_then(Value::as_str)
                    .filter(|code| ERROR_CODES.contains(code))
            {
                step.insert("error_code".to_owned(), Value::String(code.to_owned()));
            }
        }

        let step_json = Value::Object(step);
        let step_size = step_json.to_string().encode_utf16().count();
        bytes += step_size + usize::from(!steps.is_empty());
        if bytes > MAX_DOING_BYTES {
            break;
        }
        steps.push(step_json);
    }
    steps.reverse();
    json!({"harness_version": harness_version, "doing": steps})
}

pub fn normalize_remote(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.contains("://") {
        let url = Url::parse(trimmed).ok()?;
        let path = clean_remote_path(url.path());
        if url.scheme() == "file" {
            return (!path.is_empty()).then_some(path);
        }
        let mut host = url.host().map_or_else(String::new, |host| host.to_string());
        if let Some(port) = url.port() {
            host.push(':');
            host.push_str(&port.to_string());
        }
        let clean = format!("{host}{path}");
        return (!clean.is_empty()).then_some(clean);
    }

    if let Some((host, path)) = parse_scp_remote(trimmed) {
        let path = clean_remote_path(path.trim_start_matches('/'));
        return Some(if path.is_empty() {
            host.to_owned()
        } else {
            format!("{host}/{path}")
        });
    }

    let clean = clean_remote_path(trimmed);
    (!clean.is_empty()).then_some(clean)
}

fn parse_scp_remote(raw: &str) -> Option<(&str, &str)> {
    let colon = raw.find(':')?;
    let host_part = &raw[..colon];
    let path = &raw[colon + 1..];
    if path.is_empty() || path.contains('\n') || path.contains('\r') {
        return None;
    }
    let host = host_part
        .rsplit_once('@')
        .map_or(host_part, |(_, host)| host);
    if host.is_empty()
        || host.contains('/')
        || host.chars().any(char::is_whitespace)
        || host.contains(':')
    {
        return None;
    }
    let user = host_part.rsplit_once('@').map(|(user, _)| user);
    if user.is_some_and(|user| {
        user.is_empty()
            || user.contains('@')
            || user.contains('/')
            || user.chars().any(char::is_whitespace)
    }) {
        return None;
    }
    Some((host, path))
}

fn clean_remote_path(raw: &str) -> String {
    let path = raw.trim_end_matches('/');
    path.strip_suffix(".git").unwrap_or(path).to_owned()
}

/// A commit with every edit to a tracked file, kept by `refs/fern/<id>`. HEAD if there are none.
/// Git works on a copy of the index, so it never locks the user's own.
pub(crate) async fn capture_head_sha(cwd: &str, id: &str) -> Result<String> {
    let dir = tempfile::tempdir()?;
    let path = git(cwd, &["rev-parse", "--git-path", "index"]).await?;
    let mut create = git_command(cwd, &["stash", "create"]);
    if let Some(copy) = copy_index(&Path::new(cwd).join(path), dir.path()).await? {
        create.env("GIT_INDEX_FILE", copy);
    }
    let stash = git_output(create, GIT_OUTPUT_LIMIT).await?;
    let stash = String::from_utf8_lossy(&stash).trim().to_owned();
    if stash.is_empty() {
        return head(cwd).await;
    }
    let reference = format!("refs/fern/{id}");
    git(cwd, &["update-ref", &reference, &stash]).await?;
    Ok(stash)
}

async fn copy_index(index: &Path, dir: &Path) -> Result<Option<PathBuf>> {
    let copy = dir.join("index");
    match fs::copy(index, &copy).await {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        copied => copied?,
    };
    // Git compares this time with the files' to find an edit within the same second.
    let written = fs::metadata(index).await?.modified()?;
    let file = fs::File::options().write(true).open(&copy).await?;
    file.into_std().await.set_modified(written)?;
    Ok(Some(copy))
}

async fn head(cwd: &str) -> Result<String> {
    let sha = git(cwd, &["rev-parse", "--verify", "HEAD"]).await?;
    if sha.len() != SHA_HEX_LEN
        || !sha
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
    {
        bail!("Invalid Git commit ID.");
    }
    Ok(sha)
}

/// Git in `cwd`, whatever repository the daemon's own environment names.
pub(crate) fn git_command(cwd: &str, args: &[&str]) -> Command {
    let mut command = Command::new("git");
    command
        .args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0)
        .kill_on_drop(true);
    for (key, _) in std::env::vars_os() {
        if is_git_context_env(&key) {
            command.env_remove(key);
        }
    }
    command
}

pub(crate) async fn git(cwd: &str, args: &[&str]) -> Result<String> {
    let output = git_output(git_command(cwd, args), GIT_OUTPUT_LIMIT).await?;
    Ok(String::from_utf8_lossy(&output).trim().to_owned())
}

/// Checks `branch` out in a new worktree at `path`, unless `stop` ends that.
pub(crate) async fn checkout(
    repo: &str,
    path: &str,
    branch: &str,
    stop: &CancellationToken,
) -> Result<()> {
    let command = git_command(repo, &["worktree", "add", path, branch]);
    let output = output(command, GIT_OUTPUT_LIMIT, CHECKOUT_TIMEOUT);
    let output = stop.run_until_cancelled(output).await;
    output.context("The checkout was stopped.")?.map(drop)
}

/// The first `limit` bytes of what Git prints.
pub(crate) async fn git_output(command: Command, limit: usize) -> Result<Vec<u8>> {
    output(command, limit, GIT_TIMEOUT).await
}

/// Ends what is left of a Git command that is cut off. Its own children write on without it.
struct Group(Option<u32>);

impl Drop for Group {
    fn drop(&mut self) {
        if let Some(pid) = self.0 {
            // SAFETY: Git was started as the leader of this group and nobody has reaped it yet.
            unsafe { libc::kill(-(pid as i32), libc::SIGKILL) };
        }
    }
}

async fn output(mut command: Command, limit: usize, time: Duration) -> Result<Vec<u8>> {
    let mut child = command.spawn().context("Could not start Git.")?;
    let mut group = Group(child.id());
    let stdout = child.stdout.take().context("Git stdout was unavailable.")?;
    let stderr = child.stderr.take().context("Git stderr was unavailable.")?;
    let result = timeout(time, async {
        tokio::join!(
            read_capped(stdout, limit),
            read_capped(stderr, GIT_OUTPUT_LIMIT),
            async {
                let status = child.wait().await;
                group.0 = None;
                status
            }
        )
    })
    .await;

    let (stdout, stderr, status) = match result {
        Ok((stdout, stderr, status)) => (stdout?, stderr?, status?),
        Err(_) => {
            drop(group);
            let _ = child.kill().await;
            bail!("Git command timed out after {} seconds.", time.as_secs());
        }
    };
    if !status.success() {
        let stdout = String::from_utf8_lossy(&stdout).trim().to_owned();
        let stderr = String::from_utf8_lossy(&stderr).trim().to_owned();
        let message = if !stderr.is_empty() {
            stderr
        } else if !stdout.is_empty() {
            stdout
        } else {
            let name = command.as_std().get_args().next().unwrap_or_default();
            format!("git {} failed", name.display())
        };
        bail!("{message}");
    }
    Ok(stdout)
}

async fn read_capped<R: tokio::io::AsyncRead + Unpin>(
    mut reader: R,
    limit: usize,
) -> io::Result<Vec<u8>> {
    let mut output = Vec::with_capacity(limit.min(8192));
    // On the heap: an array would be part of every future that runs Git, up to the start of an agent.
    let mut buffer = vec![0u8; 8192];
    loop {
        let count = reader.read(&mut buffer).await?;
        if count == 0 {
            return Ok(output);
        }
        let keep = count.min(limit.saturating_sub(output.len()));
        output.extend_from_slice(&buffer[..keep]);
    }
}

fn is_git_context_env(key: &std::ffi::OsStr) -> bool {
    let Some(key) = key.to_str() else {
        return false;
    };
    key.starts_with("GIT_AUTHOR_")
        || key.starts_with("GIT_COMMITTER_")
        || matches!(
            key,
            "GIT_DIR" | "GIT_WORK_TREE" | "GIT_INDEX_FILE" | "GIT_COMMON_DIR"
        )
}

fn is_private_file(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    let private_base = [
        "credential",
        "credentials",
        "secret",
        "secrets",
        "auth",
        "session",
        "id_rsa",
        "id_ed25519",
    ]
    .iter()
    .any(|prefix| {
        lower
            .strip_prefix(prefix)
            .is_some_and(|tail| tail.is_empty() || tail.starts_with('.'))
    });
    private_base
        || [".pem", ".key", ".p12", ".pfx"]
            .iter()
            .any(|extension| lower.ends_with(extension))
}

fn walk_snapshot<'a>(
    dir: &'a Path,
    root: &'a Path,
    files: &'a mut Map<String, Value>,
    total: &'a mut usize,
) -> Pin<Box<dyn Future<Output = ()> + Send + 'a>> {
    Box::pin(async move {
        if files.len() >= SNAP_MAX_FILES || *total >= SNAP_MAX_TOTAL_BYTES {
            return;
        }
        let mut reader = match fs::read_dir(dir).await {
            Ok(reader) => reader,
            Err(_) => return,
        };
        let mut entries = Vec::new();
        while let Ok(Some(entry)) = reader.next_entry().await {
            entries.push(entry);
        }
        entries.sort_by_key(|entry| entry.file_name());

        for entry in entries {
            if files.len() >= SNAP_MAX_FILES || *total >= SNAP_MAX_TOTAL_BYTES {
                break;
            }
            let name = entry.file_name();
            let name_text = name.to_string_lossy();
            if name_text.starts_with('.')
                || name_text == "node_modules"
                || is_private_file(&name_text)
            {
                continue;
            }
            let file_type = match entry.file_type().await {
                Ok(file_type) => file_type,
                Err(_) => continue,
            };
            if file_type.is_symlink() {
                continue;
            }
            let path = entry.path();
            if file_type.is_dir() {
                walk_snapshot(&path, root, files, total).await;
                continue;
            }
            if !file_type.is_file() {
                continue;
            }

            let mut options = fs::OpenOptions::new();
            options.read(true);
            #[cfg(unix)]
            {
                options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
            }
            let mut file = match options.open(&path).await {
                Ok(file) => file,
                Err(_) => continue,
            };
            let metadata = match file.metadata().await {
                Ok(metadata) if metadata.is_file() => metadata,
                _ => continue,
            };
            let size = metadata.len();
            if size > SNAP_MAX_FILE_BYTES as u64
                || size > SNAP_MAX_TOTAL_BYTES.saturating_sub(*total) as u64
            {
                continue;
            }

            let mut bytes = vec![0u8; size as usize];
            let mut read = 0usize;
            let mut read_failed = false;
            while read < bytes.len() {
                match file.read(&mut bytes[read..]).await {
                    Ok(0) => break,
                    Err(_) => {
                        read_failed = true;
                        break;
                    }
                    Ok(count) => read += count,
                }
            }
            if read_failed {
                continue;
            }
            bytes.truncate(read);
            if bytes.contains(&0) {
                continue;
            }
            let Ok(relative) = path.strip_prefix(root) else {
                continue;
            };
            let relative = relative
                .components()
                .map(|component| component.as_os_str().to_string_lossy())
                .collect::<Vec<_>>()
                .join("/");
            files.insert(
                relative,
                Value::String(String::from_utf8_lossy(&bytes).into_owned()),
            );
            *total += read;
        }
    })
}

async fn diff_files(cwd: &str, before: &Value) -> Result<String> {
    let after = snapshot_files(cwd).await?;
    let mut paths = BTreeSet::new();
    if let Some(before) = before.as_object() {
        paths.extend(before.keys().cloned());
    }
    if let Some(after) = after.as_object() {
        paths.extend(after.keys().cloned());
    }
    let mut chunks = Vec::new();
    for path in paths {
        let previous = before.get(&path).and_then(Value::as_str);
        let next = after.get(&path).and_then(Value::as_str);
        if previous == next {
            continue;
        }
        chunks.push(file_diff(&path, previous, next));
    }
    Ok(chunks.join("\n\n"))
}

fn file_diff(path: &str, before: Option<&str>, after: Option<&str>) -> String {
    let old_lines = before.map_or_else(Vec::new, |text| text.split('\n').collect::<Vec<_>>());
    let new_lines = after.map_or_else(Vec::new, |text| text.split('\n').collect::<Vec<_>>());
    let mut output = vec![
        if before.is_none() {
            "--- /dev/null".to_owned()
        } else {
            format!("--- a/{path}")
        },
        if after.is_none() {
            "+++ /dev/null".to_owned()
        } else {
            format!("+++ b/{path}")
        },
    ];

    let mut start = 0usize;
    while start < old_lines.len() && start < new_lines.len() && old_lines[start] == new_lines[start]
    {
        start += 1;
    }
    let mut end_old = old_lines.len() as isize - 1;
    let mut end_new = new_lines.len() as isize - 1;
    while end_old >= start as isize
        && end_new >= start as isize
        && old_lines[end_old as usize] == new_lines[end_new as usize]
    {
        end_old -= 1;
        end_new -= 1;
    }
    let mut line = start;
    while (line as isize) <= end_old {
        output.push(format!("-{}", old_lines[line]));
        line += 1;
    }
    line = start;
    while (line as isize) <= end_new {
        output.push(format!("+{}", new_lines[line]));
        line += 1;
    }
    output.join("\n")
}

fn gzip_base64(text: &str) -> Result<String> {
    Ok(STANDARD.encode(gzip(text)?))
}

fn gzip_output(text: &str) -> Result<String> {
    let content = if text.is_empty() { "(no output)" } else { text };
    let full = gzip(content)?;
    if full.len() <= MAX_OUTPUT_BYTES {
        return Ok(STANDARD.encode(full));
    }

    let marker = "\n...[truncated]";
    let units = content.encode_utf16().collect::<Vec<_>>();
    let mut low = 0usize;
    let mut high = units.len();
    let mut best = gzip(marker)?;
    while low <= high {
        let middle = low + (high - low) / 2;
        let mut cut = middle;
        if cut > 0 && cut < units.len() && (0xd800..=0xdbff).contains(&units[cut - 1]) {
            cut -= 1;
        }
        let prefix = String::from_utf16(&units[..cut]).context("Invalid UTF-16 output prefix")?;
        let candidate = gzip(&format!("{prefix}{marker}"))?;
        if candidate.len() <= MAX_OUTPUT_BYTES {
            best = candidate;
            low = middle + 1;
        } else {
            high = middle.saturating_sub(1);
        }
    }
    Ok(STANDARD.encode(best))
}

fn gzip(text: &str) -> Result<Vec<u8>> {
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    encoder.write_all(text.as_bytes())?;
    encoder.finish().context("Could not finish gzip output")
}

fn parse_date_ms(raw: &str) -> Option<i64> {
    if let Ok(date) = DateTime::parse_from_rfc3339(raw) {
        return Some(date.timestamp_millis());
    }
    NaiveDate::parse_from_str(raw, "%Y-%m-%d")
        .ok()?
        .and_hms_opt(0, 0, 0)
        .map(|date| date.and_utc().timestamp_millis())
}

fn required_str<'a>(value: &'a Value, key: &str) -> Result<&'a str> {
    value
        .get(key)
        .and_then(Value::as_str)
        .with_context(|| format!("CaptureInput.{key} must be a string"))
}

fn required_i64(value: &Value, key: &str) -> Result<i64> {
    if let Some(number) = value.get(key).and_then(Value::as_i64) {
        return Ok(number);
    }
    let number = value
        .get(key)
        .and_then(Value::as_f64)
        .with_context(|| format!("CaptureInput.{key} must be a number"))?;
    if !number.is_finite() || number < i64::MIN as f64 || number > i64::MAX as f64 {
        bail!("CaptureInput.{key} must be a finite timestamp.");
    }
    Ok(number.trunc() as i64)
}

fn number_as_f64(value: &Value) -> Option<f64> {
    value.as_f64().or_else(|| value.as_i64().map(|n| n as f64))
}

fn is_ident(value: &str) -> bool {
    let mut chars = value.bytes();
    let Some(first) = chars.next() else {
        return false;
    };
    if !(first.is_ascii_alphanumeric()) || value.len() > 128 {
        return false;
    }
    chars.all(|byte| {
        byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b':' | b'[' | b']' | b'-')
    })
}

fn is_tool_name(value: &str) -> bool {
    let mut chars = value.bytes();
    let Some(first) = chars.next() else {
        return false;
    };
    first.is_ascii_alphabetic()
        && value.len() <= 64
        && chars.all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::read::GzDecoder;
    use std::io::Read;
    use tempfile::TempDir;

    async fn fixture_git(cwd: &Path, args: &[&str]) -> String {
        let output = Command::new("git")
            .args(args)
            .current_dir(cwd)
            .stdin(Stdio::null())
            .output()
            .await
            .expect("fixture git should run");
        assert!(
            output.status.success(),
            "fixture git failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout).trim().to_owned()
    }

    fn capture_input(cwd: &Path) -> Value {
        json!({
            "id": "fixture-failure",
            "at": 1_766_000_000_123i64,
            "cwd": cwd.to_string_lossy(),
            "task": "implement",
            "title": "Fixture task",
            "role": "worker",
            "prompt": "fixture prompt",
            "source": {
                "harness": "codex",
                "harness_version": "0.178.0",
                "model": "fixture-model",
                "effort": "medium"
            },
            "doing": [],
            "blame": "worker",
            "detected_by": "worker_failed",
            "kind": "incomplete",
            "explanation": null,
            "repo": null,
            "base_sha": null,
            "reply": "fixture reply",
            "error": "fixture error",
            "head_sha": null,
            "beforeFiles": null
        })
    }

    fn inflate(encoded: &str) -> String {
        let bytes = STANDARD
            .decode(encoded)
            .expect("gzip payload should be base64");
        let mut decoder = GzDecoder::new(bytes.as_slice());
        let mut text = String::new();
        decoder
            .read_to_string(&mut text)
            .expect("gzip should decode");
        text
    }

    #[test]
    fn failure_uuid_is_stable_uuid_v5() {
        assert_eq!(
            failure_uuid("run", "worker"),
            "43d1123c-f570-55af-8f9a-83bdc74b84e8"
        );
    }

    #[test]
    fn remote_normalization_removes_credentials_and_git_suffix() {
        assert_eq!(
            normalize_remote("https://user:secret@example.com:8443/a/b.git/"),
            Some("example.com:8443/a/b".to_owned())
        );
        assert_eq!(
            normalize_remote("git@github.com:fixture/repo.git"),
            Some("github.com/fixture/repo".to_owned())
        );
        assert_eq!(
            normalize_remote("file:///tmp/fixture.git"),
            Some("/tmp/fixture".to_owned())
        );
        assert_eq!(normalize_remote("  "), None);
    }

    #[test]
    fn catalog_and_router_map_antigravity_ids() {
        assert_eq!(
            catalog_model_id("antigravity", "claude-opus-4"),
            "agy:claude-opus-4"
        );
        assert_eq!(catalog_model_id("codex", "gpt-test"), "gpt-test");

        let failure = to_router_failure(&json!({
            "harness": "agy",
            "model": "claude-opus-4",
            "task_type": "implement",
            "kind": "too_costly",
            "detected_by": "worker_failed",
            "quota_reset_at": "2026-12-20T12:00:00.000Z",
            "occurred_at": "2026-12-19T12:00:00.000Z",
            "blame": "worker"
        }))
        .expect("valid row should map");
        assert_eq!(failure["model"], "agy:claude-opus-4");
        assert_eq!(failure["task"], "implement");
        assert_eq!(failure["quotaUntil"], 1_797_768_000_000i64);
        assert!(to_router_failure(&json!({"blame":"worker"})).is_none());
        // Up to 1.0.2 a stopped agent was recorded like a failed one.
        let row = |explanation: &str| {
            json!({"harness":"codex","model":"gpt-test","task_type":"implement","kind":"incomplete",
                "detected_by":"worker_failed","occurred_at":"2026-12-19T12:00:00.000Z",
                "blame":"worker","explanation":explanation})
        };
        assert!(to_router_failure(&row("worker stopped")).is_none());
        assert!(to_router_failure(&row("exit status: 3")).is_some());
    }

    #[test]
    fn build_doing_filters_fields_and_reverses_steps() {
        let doing = build_doing(
            100,
            &[
                json!({
                    "kind":"tool",
                    "ts_ms":150,
                    "duration_ms":12,
                    "tool":"shell_run",
                    "ok":0,
                    "error_code":"test_failed",
                    "harness_version":"1.2.3"
                }),
                json!({"kind":"session","ts_ms":50,"tool":"unsafe tool","ok":null}),
            ],
        );
        assert_eq!(doing["harness_version"], "1.2.3");
        assert_eq!(doing["doing"][0]["ms"], 0);
        assert_eq!(doing["doing"][0].get("tool"), None);
        assert_eq!(doing["doing"][1]["tool"], "shell_run");
        assert_eq!(doing["doing"][1]["outcome"], "failed");
        assert_eq!(doing["doing"][1]["error_code"], "test_failed");
    }

    #[test]
    fn compressed_output_is_capped_with_a_truncation_marker() {
        let alphabet = b"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
        let mut state = 0x1234_5678u32;
        let content = (0..180_000)
            .map(|_| {
                state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                alphabet[((state >> 16) as usize) % alphabet.len()] as char
            })
            .collect::<String>();
        let encoded = gzip_output(&content).expect("output should gzip");
        let compressed = STANDARD.decode(&encoded).expect("base64 output");
        assert!(compressed.len() <= MAX_OUTPUT_BYTES);
        assert!(inflate(&encoded).ends_with("\n...[truncated]"));
    }

    #[tokio::test(flavor = "current_thread")]
    async fn snapshots_filter_private_and_non_text_files() {
        let temp = TempDir::new().expect("temp dir");
        let root = temp.path();
        fs::create_dir_all(root.join("nested"))
            .await
            .expect("nested dir");
        fs::create_dir_all(root.join("node_modules/pkg"))
            .await
            .expect("node modules dir");
        for (name, value) in [
            ("visible.txt", "visible"),
            (".hidden", "hidden"),
            ("credentials.json", "credential fixture"),
            ("auth.json", "auth fixture"),
            ("id_rsa", "key fixture"),
            ("private.pem", "key fixture"),
            ("binary.bin", "\0binary"),
        ] {
            fs::write(root.join(name), value)
                .await
                .expect("fixture file");
        }
        fs::write(root.join("nested/okay.txt"), "okay")
            .await
            .expect("nested file");
        fs::write(root.join("node_modules/pkg/file.txt"), "ignored")
            .await
            .expect("node modules file");

        #[cfg(unix)]
        {
            let target = root.join("outside-target.txt");
            fs::write(&target, "target").await.expect("symlink target");
            std::os::unix::fs::symlink(&target, root.join("linked.txt")).expect("fixture symlink");
        }

        let snapshot = snapshot_files(root.to_str().expect("utf8 temp path"))
            .await
            .expect("snapshot should return an object");
        assert_eq!(snapshot["visible.txt"], "visible");
        assert_eq!(snapshot["nested/okay.txt"], "okay");
        assert!(snapshot.get(".hidden").is_none());
        assert!(snapshot.get("credentials.json").is_none());
        assert!(snapshot.get("auth.json").is_none());
        assert!(snapshot.get("id_rsa").is_none());
        assert!(snapshot.get("private.pem").is_none());
        assert!(snapshot.get("binary.bin").is_none());
        assert!(snapshot.get("node_modules/pkg/file.txt").is_none());
        assert!(snapshot.get("linked.txt").is_none());
    }

    #[tokio::test(flavor = "current_thread")]
    async fn snapshots_enforce_file_and_total_byte_limits() {
        let file_limited = TempDir::new().expect("temp dir");
        for index in 0..=SNAP_MAX_FILES {
            fs::write(
                file_limited.path().join(format!("file-{index:03}.txt")),
                "x",
            )
            .await
            .expect("fixture file");
        }
        let snapshot = snapshot_files(file_limited.path().to_str().expect("utf8 path"))
            .await
            .expect("snapshot should succeed");
        assert_eq!(snapshot.as_object().expect("object").len(), SNAP_MAX_FILES);

        let byte_limited = TempDir::new().expect("temp dir");
        let text = "x".repeat(SNAP_MAX_FILE_BYTES);
        for index in 0..17 {
            fs::write(
                byte_limited.path().join(format!("file-{index:02}.txt")),
                &text,
            )
            .await
            .expect("fixture file");
        }
        let snapshot = snapshot_files(byte_limited.path().to_str().expect("utf8 path"))
            .await
            .expect("snapshot should succeed");
        assert_eq!(
            snapshot.as_object().expect("object").len(),
            SNAP_MAX_TOTAL_BYTES / SNAP_MAX_FILE_BYTES
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn inspect_git_returns_empty_for_a_non_git_workspace() {
        let temp = TempDir::new().expect("temp dir");
        assert_eq!(
            inspect_git(temp.path().to_str().expect("utf8 path")).await,
            (None, None)
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn build_failure_gzips_output_and_preserves_snapshot_diff() {
        let temp = TempDir::new().expect("temp dir");
        fs::create_dir_all(temp.path().join("src"))
            .await
            .expect("src dir");
        fs::write(temp.path().join("src/a.txt"), "new line\n")
            .await
            .expect("changed file");
        fs::write(temp.path().join("credentials.json"), "private fixture")
            .await
            .expect("private fixture");
        let mut input = capture_input(temp.path());
        input["beforeFiles"] = json!({"src/a.txt":"old line\n"});

        let record = build_failure(&input).await.expect("record should build");
        assert_eq!(record["task"], "Fixture task");
        assert_eq!(record["task_type"], "implement");
        assert_eq!(record["repo"], Value::Null);
        let prompt = inflate(record["prompt"].as_str().expect("prompt payload"));
        assert_eq!(prompt, "fixture prompt");
        let output = inflate(record["output"].as_str().expect("output payload"));
        assert!(output.contains("fixture reply"));
        assert!(output.contains("--- a/src/a.txt"));
        assert!(output.contains("-old line"));
        assert!(output.contains("+new line"));
        assert!(!output.contains("private fixture"));
    }

    #[tokio::test(flavor = "current_thread")]
    async fn git_snapshot_sha_and_commit_use_only_the_fixture_repository() {
        let temp = TempDir::new().expect("temp dir");
        let root = temp.path();
        fixture_git(root, &["init", "-q"]).await;
        fixture_git(root, &["config", "user.name", "Fixture User"]).await;
        fixture_git(root, &["config", "user.email", "fixture@example.invalid"]).await;
        fs::write(root.join("tracked.txt"), "before\n")
            .await
            .expect("initial file");
        fixture_git(root, &["add", "tracked.txt"]).await;
        fixture_git(root, &["commit", "-m", "initial"]).await;
        fixture_git(
            root,
            &["remote", "add", "origin", "git@github.com:fixture/repo.git"],
        )
        .await;

        let (base_sha, repo) = inspect_git(root.to_str().expect("utf8 temp path")).await;
        let base_sha = base_sha.expect("fixture HEAD should be valid");
        assert_eq!(repo.as_deref(), Some("github.com/fixture/repo"));
        fs::write(root.join("tracked.txt"), "after\n")
            .await
            .expect("modified fixture file");

        let mut input = capture_input(root);
        input["repo"] = json!(repo);
        input["base_sha"] = json!(base_sha);
        let record = build_failure(&input).await.expect("record should build");
        let snapshot_sha = record["head_sha"].as_str().expect("snapshot sha");
        assert_ne!(snapshot_sha, record["base_sha"].as_str().expect("base sha"));
        assert_eq!(
            fixture_git(root, &["rev-parse", "HEAD"]).await,
            record["base_sha"].as_str().expect("base sha")
        );

        let committed_sha = commit(root.to_str().expect("utf8 temp path"), "fixture commit")
            .await
            .expect("fixture commit should succeed");
        assert_ne!(committed_sha, snapshot_sha);
        assert_eq!(
            fixture_git(root, &["rev-parse", "HEAD"]).await,
            committed_sha
        );
    }
}
