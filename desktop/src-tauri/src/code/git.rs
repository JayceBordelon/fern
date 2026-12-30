// Git paths are literal and start at the root of the repository, also where a chat started below it.
use super::Result;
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
use tokio::{io::AsyncReadExt, process::Command};

pub(super) const LIMIT: usize = 2 * 1024 * 1024;
const LARGE: &str = "Too large to preview.";
const BINARY: &str = "Binary file.";
const UNAVAILABLE: &str = "Cannot read this checkout.";
const NO_BASE: &str = "No Git base for this checkout.";
const PRIVATE: &str = "Private file.";
pub(super) const INVALID: &str = "Choose a changed file in this checkout.";
const SPECIAL: &str = "Only regular files can be previewed.";

pub(super) type Untracked = BTreeMap<String, Option<i64>>;

/// The folder of the chat.
pub(super) struct Checkout {
    path: PathBuf,
    /// Of the repository around it, or the same without Git.
    root: PathBuf,
    /// Leads from the root to `path`, as in `apps/web/`. Empty if they are the same.
    start: String,
    base: Result<String>,
    // Files in `path` that Git did not track before the first message, and when each was modified.
    untracked: Untracked,
    // Those elsewhere in the repository, by their path from the root. None if they are unknown.
    outside: Option<Untracked>,
}

/// The root of the checkout that holds a folder.
pub(super) async fn repository(dir: &Path) -> Option<PathBuf> {
    let find = ["rev-parse", "--path-format=absolute", "--show-toplevel"];
    let root = String::from_utf8(git(dir, &find).await.ok()?).ok()?;
    tokio::fs::canonicalize(root.strip_suffix('\n')?).await.ok()
}

fn below(root: &Path, dir: &Path) -> Option<String> {
    let start = dir.strip_prefix(root).ok()?.to_str()?;
    Some(if start.is_empty() {
        String::new()
    } else {
        format!("{start}/")
    })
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

fn safe(path: &str) -> bool {
    !path.is_empty()
        && path.len() <= 4096
        && !path.contains('\0')
        && path
            .split('/')
            .all(|part| !matches!(part, "" | "." | "..") && !part.eq_ignore_ascii_case(".git"))
}

fn private(path: &str) -> bool {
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
fn open_file(root: &Path, path: &str) -> Result<Option<File>> {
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

fn read_file(root: &Path, path: &str) -> Result<Option<Vec<u8>>> {
    let Some(file) = open_file(root, path)? else {
        return Ok(None);
    };
    let meta = file.metadata().map_err(|_| UNAVAILABLE)?;
    if meta.len() > LIMIT as u64 {
        return Err(LARGE);
    }
    let mut out = Vec::new();
    file.take(LIMIT as u64 + 1)
        .read_to_end(&mut out)
        .map_err(|_| UNAVAILABLE)?;
    if out.len() > LIMIT {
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
    async fn read(&self, path: &str) -> Result<Option<Vec<u8>>> {
        let (root, path) = self.locate(path);
        let (root, path) = (root.to_owned(), path.to_owned());
        tokio::task::spawn_blocking(move || read_file(&root, &path))
            .await
            .map_err(|_| UNAVAILABLE)?
    }

    /// `place` is what the daemon says about it.
    pub async fn open(place: &Value) -> Result<Self> {
        let path = PathBuf::from(place["path"].as_str().ok_or(UNAVAILABLE)?);
        let found = repository(&path).await;
        let found = found.and_then(|root| Some((below(&root, &path)?, root)));
        let base = place["base"].as_str().unwrap_or_default();
        let known = matches!(base.len(), 40 | 64) && base.bytes().all(|b| b.is_ascii_hexdigit());
        let base = match (known, found.is_some()) {
            (false, _) => Err(NO_BASE),
            (true, false) => Err(UNAVAILABLE),
            (true, true) => Ok(base.into()),
        };
        let (start, root) = found.unwrap_or_else(|| (String::new(), path.clone()));
        Ok(Self {
            path,
            root,
            start,
            base,
            untracked: Untracked::deserialize(&place["untracked"]).unwrap_or_default(),
            outside: Deserialize::deserialize(&place["outside"]).unwrap_or_default(),
        })
    }

    /// The path from the root of what the chat named, which starts at its own folder.
    pub fn name(&self, asked: &str) -> Option<String> {
        let path = match Path::new(asked).strip_prefix(&self.root) {
            Ok(path) => path.to_str()?.to_owned(),
            Err(_) => format!("{}{asked}", self.start),
        };
        (!asked.is_empty() && safe(&path)).then_some(path)
    }

    /// The folder through which a file is read, and its path there. What is above the start of the
    /// chat counts only for a file elsewhere.
    fn locate<'a>(&self, path: &'a str) -> (&Path, &'a str) {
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

    /// The letter of Git for what this chat did to one file.
    async fn change(&self, base: &str, path: &str) -> Result<Option<char>> {
        let diff = [
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--no-renames",
            "--name-status",
            "-z",
            base,
            "--",
            path,
        ];
        let new = [
            "ls-files",
            "--others",
            "--exclude-standard",
            "-z",
            "--",
            path,
        ];
        let (diff, new) = (git(&self.root, &diff).await?, git(&self.root, &new).await?);
        let kind = if new.split(|b| *b == 0).any(|name| name == path.as_bytes()) {
            Some('?')
        } else {
            let fields: Vec<_> = diff.split(|b| *b == 0).collect();
            let mut rows = fields.chunks_exact(2);
            let row = rows.find(|row| row[1] == path.as_bytes());
            row.and_then(|row| row[0].first()).map(|kind| *kind as char)
        };
        Ok(kind.filter(|kind| !self.earlier(path, *kind)))
    }

    /// `path` starts at the root.
    pub async fn diff(&self, path: &str) -> Result<String> {
        let base = self.base.as_ref().map_err(|reason| *reason)?;
        if tokio::fs::canonicalize(&self.path).await.as_ref().ok() != Some(&self.path) {
            return Err(UNAVAILABLE);
        }
        let kind = self.change(base, path).await?;
        let kind = kind.ok_or("No changes in this run.")?;
        // Both sides have to be text of a sensible size.
        if let Some(now) = self.read(path).await? {
            text(now)?;
        }
        if !matches!(kind, 'A' | '?') {
            let name = format!("{base}:{path}");
            text(git(&self.root, &["cat-file", "blob", &name]).await?)?;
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
            args.extend([base, "--", path]);
        }
        let patch = text(git(&self.root, &args).await?)?;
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
