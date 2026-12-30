use anyhow::{Context, Result, bail};
use sha1::{Digest, Sha1};
use std::{
    io,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{fs, io::AsyncReadExt, process::Command, time::timeout};
use tokio_util::sync::CancellationToken;
use url::Url;

const FAILURE_NAMESPACE: [u8; 16] = [
    0x9f, 0x3a, 0x6d, 0x10, 0x4b, 0x2c, 0x4e, 0x8f, 0x9a, 0x1b, 0x2c, 0x3d, 0x4e, 0x5f, 0x6a, 0x05,
];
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

/// A commit with every edit to a tracked file, kept by `refs/heldout/<id>`. HEAD if there are none.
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
    let reference = format!("refs/heldout/{id}");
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

#[cfg(test)]
mod tests {
    use super::*;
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
    fn only_claude_on_antigravity_gets_a_prefix() {
        assert_eq!(
            catalog_model_id("antigravity", "claude-opus-4"),
            "agy:claude-opus-4"
        );
        assert_eq!(catalog_model_id("codex", "gpt-test"), "gpt-test");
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
        let base = fixture_git(root, &["rev-parse", "HEAD"]).await;
        fs::write(root.join("tracked.txt"), "after\n")
            .await
            .expect("modified fixture file");

        let cwd = root.to_str().expect("utf8 temp path");
        let snapshot = capture_head_sha(cwd, "fixture").await.expect("snapshot");
        assert_ne!(snapshot, base);
        assert_eq!(fixture_git(root, &["rev-parse", "HEAD"]).await, base);

        let committed = commit(cwd, "fixture commit")
            .await
            .expect("fixture commit should succeed");
        assert_ne!(committed, snapshot);
        assert_eq!(fixture_git(root, &["rev-parse", "HEAD"]).await, committed);
    }
}
