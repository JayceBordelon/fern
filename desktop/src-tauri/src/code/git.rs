// Git paths are literal, relative to the watched directory, even in a subdirectory.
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
const REMOVED: &str = "Worktree and branch removed.";
const PRIVATE: &str = "Private file.";
const INVALID: &str = "Choose a changed file in this checkout.";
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
    pub path: PathBuf,
    base: String,
    kept: Option<Kept>,
    // Files that Git did not track before the first message, and when each was modified.
    untracked: Untracked,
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
        let (root, path) = (self.path.clone(), path.to_owned());
        tokio::task::spawn_blocking(move || read_file(&root, &path, limit))
            .await
            .map_err(|_| UNAVAILABLE)?
    }

    /// `place` is what the daemon says about one checkout.
    pub fn new(place: &Value) -> Result<Self> {
        let field = |name: &str| place[name].as_str();
        let base = field("base").unwrap_or_default();
        if !matches!(base.len(), 40 | 64) || !base.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err("No Git base for this checkout.");
        }
        Ok(Self {
            path: field("path").ok_or(UNAVAILABLE)?.into(),
            base: base.into(),
            kept: field("repo")
                .zip(field("branch"))
                .map(|(repo, branch)| Kept {
                    repo: repo.into(),
                    branch: format!("refs/heads/{branch}"),
                }),
            // Only the session's own folder can hold files from before its first message.
            untracked: Untracked::deserialize(&place["untracked"]).unwrap_or_default(),
        })
    }

    pub fn removed(&self) -> bool {
        self.kept.is_some()
    }

    fn directory(&self) -> &Path {
        self.kept.as_ref().map_or(&self.path, |kept| &kept.repo)
    }

    async fn blob(&self, revision: &str, path: &str) -> Result<Vec<u8>> {
        // A repository has no current folder to start from.
        let start = if self.removed() { "" } else { "./" };
        let name = format!("{revision}:{start}{path}");
        git(self.directory(), &["cat-file", "blob", &name]).await
    }

    pub async fn changes(&self, scope: &str) -> Result<Changes> {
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
            "--relative",
            "--no-renames",
            "--name-status",
            "-z",
            &self.base,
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
                // Adding or committing a file does not change it.
                let earlier = self.untracked.get(&path);
                if earlier.is_some_and(|at| *at == modified(&self.path.join(&path))) {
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

    pub async fn preview(&self, name: &str, side: Side) -> Result<String> {
        if name.ends_with('/') {
            return Err("Untracked folder. Open it in your workspace to see its files.");
        }
        let path = Path::new(name)
            .strip_prefix(&self.path)
            .unwrap_or(Path::new(name))
            .to_str()
            .filter(|s| safe(s))
            .ok_or(INVALID)?;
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
            Some(text(self.blob(&self.base, path).await?)?)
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
            args.push(&self.base);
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
