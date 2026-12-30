// Git paths are literal and start at the root of the repository, also where a chat started below it.
use super::{MAX_FILES, Result, Side};
use rustix::fs::{Mode, OFlags, openat};
use serde::Deserialize;
use serde_json::Value;
use std::{
    collections::BTreeMap,
    fs::File,
    io::Read,
    path::{Path, PathBuf},
    process::Stdio,
    time::UNIX_EPOCH,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, BufReader},
    process::Command,
};

pub(super) const LIMIT: usize = 2 * 1024 * 1024;
const LARGE: &str = "Too large to preview.";
const BINARY: &str = "Binary file.";
const UNAVAILABLE: &str = "Cannot read this checkout.";
const NO_BASE: &str = "No Git base for this checkout.";
const REMOVED: &str = "Worktree and branch removed.";
const PRIVATE: &str = "Private file.";
pub(super) const INVALID: &str = "Choose a changed file in this checkout.";
const SPECIAL: &str = "Only regular files can be previewed.";

#[derive(Default)]
pub(super) struct Changes {
    pub files: BTreeMap<String, char>,
    pub more: usize,
}
pub(super) type Untracked = BTreeMap<String, Option<i64>>;

/// A finished agent's worktree can be gone. Its branch in the repository holds what it did.
struct Kept {
    repo: PathBuf,
    branch: String,
}

pub(super) struct Checkout {
    /// Where the chat or the agent started.
    path: PathBuf,
    pub root: PathBuf,
    /// Leads from the root to `path`, as in `apps/web/`. Empty if they are the same.
    pub start: String,
    /// The folder of the main checkout, or `path` without Git. It names the project.
    pub project: PathBuf,
    base: Result<String>,
    kept: Option<Kept>,
    // Files in `path` that Git did not track before the first message, and when each was modified.
    untracked: Untracked,
    // Those elsewhere in the repository, by their path from the root. None if they are unknown.
    outside: Option<Untracked>,
}

/// The root of the checkout that holds a folder, and the Git folder that all its worktrees share.
async fn repository(dir: &Path) -> Option<(PathBuf, PathBuf)> {
    let find = [
        "rev-parse",
        "--path-format=absolute",
        "--show-toplevel",
        "--git-common-dir",
    ];
    let found = String::from_utf8(git(dir, &find).await.ok()?).ok()?;
    let (root, common) = found.strip_suffix('\n')?.split_once('\n')?;
    let root = tokio::fs::canonicalize(root).await.ok()?;
    Some((root, common.into()))
}

/// The root above a folder, and what leads from there to the folder. Without Git it is its own root.
pub(super) async fn top(dir: &Path) -> (PathBuf, String) {
    let found = repository(dir).await;
    found
        .and_then(|(root, _)| Some((below(&root, dir)?, root)))
        .map_or_else(
            || (dir.into(), String::new()),
            |(start, root)| (root, start),
        )
}

fn below(root: &Path, dir: &Path) -> Option<String> {
    let start = dir.strip_prefix(root).ok()?.to_str()?;
    Some(if start.is_empty() {
        String::new()
    } else {
        format!("{start}/")
    })
}

async fn main_checkout(common: &Path) -> PathBuf {
    if common.file_name().is_some_and(|name| name == ".git")
        && let Some(folder) = common.parent()
    {
        return folder.into();
    }
    // The Git folder of a submodule knows where the files are. A bare repository has none.
    match git(common, &["rev-parse", "--show-toplevel"]).await {
        Ok(root) => String::from_utf8_lossy(&root).trim_end().into(),
        Err(_) if common.extension().is_some_and(|end| end == "git") => common.with_extension(""),
        Err(_) => common.into(),
    }
}

// The enclosing command has one deadline for all its Git processes. Dropping
// a read on timeout or at the byte limit also terminates its child.
fn command(root: &Path, args: &[&str]) -> Command {
    let mut cmd = Command::new("git");
    for (key, _) in std::env::vars_os() {
        if key.as_encoded_bytes().starts_with(b"GIT_") {
            cmd.env_remove(key);
        }
    }
    cmd.current_dir(root)
        .args([
            "--no-pager",
            "--no-optional-locks",
            "--literal-pathspecs",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "diff.submodule=short",
        ])
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_NO_LAZY_FETCH", "1")
        .env("LC_ALL", "C")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    cmd
}

async fn git(root: &Path, args: &[&str]) -> Result<Vec<u8>> {
    let mut child = command(root, args)
        .spawn()
        .map_err(|_| "Could not start Git.")?;
    let mut out = Vec::new();
    child
        .stdout
        .take()
        .unwrap()
        .take(LIMIT as u64 + 1)
        .read_to_end(&mut out)
        .await
        .map_err(|_| UNAVAILABLE)?;
    if out.len() > LIMIT {
        return Err(LARGE);
    }
    let status = child.wait().await.map_err(|_| UNAVAILABLE)?;
    if status.success() || (status.code() == Some(1) && args.contains(&"--no-index")) {
        Ok(out)
    } else {
        Err(UNAVAILABLE)
    }
}

pub(super) fn safe(path: &str) -> bool {
    !path.is_empty()
        && path.len() <= 4096
        && !path.contains('\0')
        && path
            .split('/')
            .all(|part| !matches!(part, "" | "." | "..") && !part.eq_ignore_ascii_case(".git"))
}

pub(super) fn private(path: &str) -> bool {
    path.split('/').any(|part| {
        let name = part.to_ascii_lowercase();
        matches!(
            name.as_str(),
            ".claude.json"
                | ".ssh"
                | ".aws"
                | ".gnupg"
                | ".netrc"
                | ".npmrc"
                | ".env"
                | "credentials"
                | "credentials.json"
                | "id_rsa"
                | "id_ed25519"
                | "id_ecdsa"
                | "id_dsa"
        ) || name.starts_with(".env.")
            || [".pem", ".key", ".p12", ".pfx", ".jks", ".keystore", ".kdbx"]
                .iter()
                .any(|end| name.ends_with(end))
    })
}

// Open each component relative to the preceding handle. Neither a link in a
// parent directory nor a file swapped out for a pipe may escape or stall a read.
pub(super) fn open_file(root: &Path, path: &str) -> Result<Option<File>> {
    if private(path) {
        return Err(PRIVATE);
    }
    let mut file = File::from(
        rustix::fs::open(
            root,
            OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::empty(),
        )
        .map_err(|_| UNAVAILABLE)?,
    );
    for part in path.split('/') {
        let flags = OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC;
        file = match openat(&file, part, flags, Mode::empty()) {
            Ok(fd) => fd.into(),
            Err(rustix::io::Errno::NOENT) => return Ok(None),
            Err(_) => return Err(SPECIAL),
        };
    }
    let meta = file.metadata().map_err(|_| UNAVAILABLE)?;
    if !meta.is_file() {
        return Err(SPECIAL);
    }
    Ok(Some(file))
}

fn read_file(root: &Path, path: &str, limit: usize) -> Result<Option<Vec<u8>>> {
    let Some(file) = open_file(root, path)? else {
        return Ok(None);
    };
    let meta = file.metadata().map_err(|_| UNAVAILABLE)?;
    if meta.len() > limit as u64 {
        return Err(LARGE);
    }
    let mut out = Vec::new();
    file.take(limit as u64 + 1)
        .read_to_end(&mut out)
        .map_err(|_| UNAVAILABLE)?;
    if out.len() > limit {
        return Err(LARGE);
    }
    Ok(Some(out))
}

/// In milliseconds since 1970, of a link itself and not of its target.
pub(super) fn modified(path: &Path) -> Option<i64> {
    let at = path.symlink_metadata().ok()?.modified().ok()?;
    let since = at.duration_since(UNIX_EPOCH).ok()?;
    since.as_millis().try_into().ok()
}

fn text(bytes: Vec<u8>) -> Result<String> {
    if bytes.contains(&0) {
        return Err(BINARY);
    }
    String::from_utf8(bytes).map_err(|_| BINARY)
}

impl Checkout {
    async fn read(&self, path: &str, limit: usize) -> Result<Option<Vec<u8>>> {
        let (root, path) = self.locate(path);
        let (root, path) = (root.to_owned(), path.to_owned());
        tokio::task::spawn_blocking(move || read_file(&root, &path, limit))
            .await
            .map_err(|_| UNAVAILABLE)?
    }

    /// `place` is what the daemon says about one checkout.
    pub async fn open(author: &str, place: &Value) -> Result<Self> {
        let field = |name: &str| place[name].as_str();
        let path = PathBuf::from(field("path").ok_or(UNAVAILABLE)?);
        let kept = field("repo")
            .zip(field("branch"))
            .map(|(repo, branch)| Kept {
                repo: repo.into(),
                branch: format!("refs/heads/{branch}"),
            });
        let found = match kept {
            Some(_) => None,
            None => repository(&path).await,
        };
        let found = found.and_then(|(root, common)| Some((below(&root, &path)?, root, common)));
        // An agent's own folder is a root. Without a usable .git there, Git answers for a repository
        // further up.
        let found = found.filter(|(start, ..)| author == "lead" || start.is_empty());

        let mut common = kept.as_ref().map(|kept| kept.repo.clone());
        common = common.or_else(|| found.as_ref().map(|(.., common)| common.clone()));
        let mut folder = path.clone();
        if common.is_none()
            && let Some(source) = field("source")
        {
            folder = tokio::fs::canonicalize(source)
                .await
                .unwrap_or_else(|_| source.into());
            common = repository(&folder).await.map(|(_, common)| common);
        }
        let project = match common {
            Some(common) => main_checkout(&common).await,
            None => folder,
        };

        let base = field("base").unwrap_or_default();
        let known = matches!(base.len(), 40 | 64) && base.bytes().all(|b| b.is_ascii_hexdigit());
        let base = match (known, found.is_some() || kept.is_some()) {
            (false, _) => Err(NO_BASE),
            (true, false) => Err(UNAVAILABLE),
            (true, true) => Ok(base.into()),
        };
        let (start, root, _) =
            found.unwrap_or_else(|| (String::new(), path.clone(), PathBuf::new()));
        Ok(Self {
            path,
            root,
            start,
            project,
            base,
            kept,
            // Only the session's own folder can hold files from before its first message.
            untracked: Untracked::deserialize(&place["untracked"]).unwrap_or_default(),
            outside: Deserialize::deserialize(&place["outside"]).unwrap_or_default(),
        })
    }

    /// The path from the root of what somebody named. A name from the list starts there already, and
    /// any other one where the chat or the agent did.
    pub fn name(&self, asked: &str, rooted: bool) -> Option<String> {
        let path = match Path::new(asked).strip_prefix(&self.root) {
            Ok(path) => path.to_str()?.to_owned(),
            Err(_) if rooted => asked.to_owned(),
            Err(_) => format!("{}{asked}", self.start),
        };
        (!asked.is_empty() && safe(&path)).then_some(path)
    }

    /// The folder through which a file is read, and its path there. What is above the start of the
    /// chat counts only for a file elsewhere.
    pub fn locate<'a>(&self, path: &'a str) -> (&Path, &'a str) {
        match path.strip_prefix(&self.start) {
            Some(inner) => (&self.path, inner),
            None => (&self.root, path),
        }
    }

    /// Whether this is a file of the user from before the first message.
    fn earlier(&self, path: &str, kind: char) -> bool {
        let known = match (path.strip_prefix(&self.start), &self.outside) {
            (Some(inner), _) => self.untracked.get(inner),
            (None, Some(outside)) => outside.get(path),
            // It can be one, and nobody can tell any more.
            (None, None) => return matches!(kind, 'A' | '?'),
        };
        // Adding or committing a file does not change it.
        known.is_some_and(|at| *at == modified(&self.root.join(path)))
    }

    pub async fn changed(&self, path: &str) -> Result<bool> {
        Ok(self.changes(path).await?.files.contains_key(path))
    }

    pub fn removed(&self) -> bool {
        self.kept.is_some()
    }

    fn directory(&self) -> &Path {
        self.kept.as_ref().map_or(&self.root, |kept| &kept.repo)
    }

    async fn blob(&self, revision: &str, path: &str) -> Result<Vec<u8>> {
        let name = format!("{revision}:{path}");
        git(self.directory(), &["cat-file", "blob", &name]).await
    }

    pub async fn changes(&self, scope: &str) -> Result<Changes> {
        let base = self.base.as_ref().map_err(|reason| *reason)?;
        if let Some(Kept { repo, branch }) = &self.kept {
            let find = ["rev-parse", "--verify", "--quiet", branch];
            git(repo, &find).await.map_err(|_| REMOVED)?;
        } else if tokio::fs::canonicalize(&self.path).await.as_ref().ok() != Some(&self.path) {
            return Err(UNAVAILABLE);
        }
        let mut diff = vec![
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--no-renames",
            "--name-status",
            "-z",
            base,
        ];
        diff.extend(self.kept.as_ref().map(|kept| kept.branch.as_str()));
        diff.extend(["--", scope]);
        let new = [
            "ls-files",
            "--others",
            "--exclude-standard",
            "-z",
            "--",
            scope,
        ];
        // A path listing can exceed the preview byte limit. Count the excess
        // records without keeping their names in memory.
        let mut changes = Changes::default();
        let passes = [diff.as_slice(), new.as_slice()];
        // A branch has no untracked files.
        for args in &passes[..if self.removed() { 1 } else { 2 }] {
            let mut child = command(self.directory(), args)
                .spawn()
                .map_err(|_| "Could not start Git.")?;
            let mut fields = BufReader::new(child.stdout.take().unwrap()).split(0);
            while let Some(field) = fields.next_segment().await.map_err(|_| UNAVAILABLE)? {
                let (kind, name) = if args[0] == "diff" {
                    let kind = *field.first().ok_or(INVALID)? as char;
                    let name = fields
                        .next_segment()
                        .await
                        .map_err(|_| UNAVAILABLE)?
                        .ok_or(INVALID)?;
                    (kind, name)
                } else {
                    ('?', field)
                };
                let path = String::from_utf8(name).map_err(|_| INVALID)?;
                if !safe(path.strip_suffix('/').unwrap_or(&path)) {
                    continue;
                }
                if self.earlier(&path, kind) {
                    continue;
                }
                if changes.files.len() < MAX_FILES {
                    changes.files.insert(path, kind);
                } else {
                    changes.more += 1;
                }
            }
            if !child.wait().await.map_err(|_| UNAVAILABLE)?.success() {
                return Err(UNAVAILABLE);
            }
        }
        Ok(changes)
    }

    /// `path` starts at the root.
    pub async fn preview(&self, path: &str, side: Side) -> Result<String> {
        let base = self.base.as_ref().map_err(|reason| *reason)?;
        if path.ends_with('/') {
            return Err("Untracked folder. Open it in your project to see its files.");
        }
        if !safe(path) {
            return Err(INVALID);
        }
        let kind = *self
            .changes(path)
            .await?
            .files
            .get(path)
            .ok_or("No changes in this run.")?;
        let current = match &self.kept {
            Some(_) if private(path) => return Err(PRIVATE),
            Some(_) if kind == 'D' => None,
            Some(kept) => Some(self.blob(&kept.branch, path).await?),
            None => self.read(path, LIMIT).await?,
        }
        .map(text)
        .transpose()?;
        if matches!(side, Side::File) {
            return current.ok_or("File deleted.");
        }
        let old = if matches!(kind, 'A' | '?') {
            None
        } else {
            Some(text(self.blob(base, path).await?)?)
        };
        if matches!(side, Side::Base) {
            return old.ok_or("New file.");
        }

        let mut args = vec![
            "diff",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            "--no-renames",
            "--unified=3",
        ];
        let relative = format!("./{path}");
        if kind == '?' {
            args.extend(["--no-index", "--", "/dev/null", &relative]);
        } else {
            args.push(base);
            args.extend(self.kept.as_ref().map(|kept| kept.branch.as_str()));
            args.extend(["--", path]);
        }
        let patch = text(git(self.directory(), &args).await?)?;
        if patch.lines().any(|line| line.starts_with("Binary files ")) {
            return Err(BINARY);
        }
        if !patch.lines().any(|line| line.starts_with("@@ ")) {
            return Err(match kind {
                'A' | '?' => "Empty file added.",
                'D' => "Empty file deleted.",
                _ => "No text changes.",
            });
        }
        Ok(patch)
    }
}
