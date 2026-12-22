// Git paths are literal, relative to the watched directory, even in a subdirectory.
use super::{Result, Side};
use rustix::fs::{Mode, OFlags, openat};
use std::{
    collections::BTreeMap,
    fs::File,
    io::Read,
    path::{Path, PathBuf},
    process::Stdio,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::Command,
};

const LIMIT: usize = 512 * 1024;
const LARGE: &str = "Too large to preview.";
const BINARY: &str = "Binary file.";
const UNAVAILABLE: &str = "Cannot read this checkout.";
const INVALID: &str = "Choose a changed file in this checkout.";
const SPECIAL: &str = "Only regular files can be previewed.";

type Changes = BTreeMap<String, char>;
type Original = Result<Option<Vec<u8>>>;

pub(super) struct Checkout {
    pub path: PathBuf,
    base: String,
    // Dirty files at chat open, held only in memory. Clean files use the original commit.
    before: BTreeMap<String, Original>,
}

// The enclosing command has one deadline for all its Git processes. Dropping
// a read on timeout or at the byte limit also terminates its child.
async fn git(root: &Path, args: &[&str], input: Option<&[u8]>) -> Result<Vec<u8>> {
    let mut cmd = Command::new("git");
    for (key, _) in std::env::vars_os() {
        if key.as_encoded_bytes().starts_with(b"GIT_") {
            cmd.env_remove(key);
        }
    }
    let mut child = cmd
        .current_dir(root)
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
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| "Could not start Git.")?;
    let send = async {
        if let Some(data) = input {
            child
                .stdin
                .take()
                .unwrap()
                .write_all(data)
                .await
                .map_err(|_| UNAVAILABLE)?;
        }
        Ok(())
    };
    let mut out = Vec::new();
    let read = async {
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
        Ok(())
    };
    tokio::try_join!(send, read)?;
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
        ) || name.starts_with(".env.")
            || name.ends_with(".pem")
            || name.ends_with(".key")
    })
}

// Open each component relative to the preceding handle. Neither a link in a
// parent directory nor a file swapped out for a pipe may escape or stall a read.
fn read_file(root: &Path, path: &str, limit: usize) -> Original {
    if private(path) {
        return Err("Private file.");
    }
    let mut file = File::open(root).map_err(|_| UNAVAILABLE)?;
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

fn text(bytes: Vec<u8>) -> Result<String> {
    if bytes.contains(&0) {
        return Err(BINARY);
    }
    if bytes.iter().filter(|&&b| b == b'\n').count() > 8000 {
        return Err(LARGE);
    }
    String::from_utf8(bytes).map_err(|_| BINARY)
}

impl Checkout {
    async fn read(&self, path: &str, limit: usize) -> Original {
        let (root, path) = (self.path.clone(), path.to_owned());
        tokio::task::spawn_blocking(move || read_file(&root, &path, limit))
            .await
            .map_err(|_| UNAVAILABLE)?
    }

    pub fn new(path: PathBuf, base: &str) -> Result<Self> {
        if !matches!(base.len(), 40 | 64) || !base.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err("No Git base for this checkout.");
        }
        Ok(Self {
            path,
            base: base.into(),
            before: BTreeMap::new(),
        })
    }

    pub async fn start(path: &Path) -> Result<Self> {
        let sha = git(path, &["rev-parse", "--verify", "HEAD^{commit}"], None)
            .await
            .map_err(|_| "Choose a Git workspace with an initial commit.")?;
        let mut tree = Self::new(path.into(), text(sha)?.trim())?;
        let mut budget = 2 * 1024 * 1024;
        for name in tree.paths(".").await?.into_keys() {
            let original = tree.read(&name, LIMIT.min(budget)).await;
            if let Ok(Some(bytes)) = &original {
                budget -= bytes.len()
            }
            tree.before.insert(name, original);
        }
        Ok(tree)
    }

    async fn paths(&self, scope: &str) -> Result<Changes> {
        if tokio::fs::canonicalize(&self.path).await.as_ref().ok() != Some(&self.path) {
            return Err(UNAVAILABLE);
        }
        let diff = [
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--relative",
            "--no-renames",
            "--name-status",
            "-z",
            &self.base,
            "--",
            scope,
        ];
        let new = [
            "ls-files",
            "--others",
            "--exclude-standard",
            "-z",
            "--",
            scope,
        ];
        let (tracked, other) =
            tokio::try_join!(git(&self.path, &diff, None), git(&self.path, &new, None))?;
        let mut files = Changes::new();
        let tracked = std::str::from_utf8(&tracked).map_err(|_| INVALID)?;
        let mut fields = tracked.split_terminator('\0');
        while let Some(kind) = fields.next() {
            let path = fields.next().ok_or(INVALID)?;
            if safe(path) {
                files.insert(path.into(), kind.chars().next().ok_or(INVALID)?);
            }
        }
        for path in std::str::from_utf8(&other)
            .map_err(|_| INVALID)?
            .split_terminator('\0')
        {
            if safe(path) {
                files.insert(path.into(), '?');
            }
        }
        if files.len() > 4000 {
            return Err("Too many changed files to list.");
        }
        Ok(files)
    }

    pub async fn changes(&self, scope: &str) -> Result<Changes> {
        let mut files = self.paths(scope).await?;
        for (path, start) in &self.before {
            if scope != "." && scope != path {
                continue;
            }
            let Ok(old) = start else { continue };
            let kind = match (old, self.read(path, LIMIT).await) {
                (old, Ok(ref now)) if old == now => {
                    files.remove(path);
                    continue;
                }
                (None, _) => 'A',
                (_, Ok(None)) => 'D',
                _ => 'M',
            };
            files.insert(path.clone(), kind);
        }
        Ok(files)
    }

    pub async fn preview(&self, name: &str, side: Side) -> Result<String> {
        let path = Path::new(name)
            .strip_prefix(&self.path)
            .unwrap_or(Path::new(name))
            .to_str()
            .filter(|s| safe(s))
            .ok_or(INVALID)?;
        let kind = *self
            .changes(path)
            .await?
            .get(path)
            .ok_or("No changes in this run.")?;
        let current = self.read(path, LIMIT).await?.map(text).transpose()?;
        if matches!(side, Side::File) {
            return current.ok_or("File deleted.");
        }
        let old = match self.before.get(path) {
            Some(data) => data.clone()?,
            None if matches!(kind, 'A' | '?') => None,
            None => Some(
                git(
                    &self.path,
                    &["cat-file", "blob", &format!("{}:./{path}", self.base)],
                    None,
                )
                .await?,
            ),
        }
        .map(text)
        .transpose()?;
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
        let mut input = None;
        if self.before.contains_key(path) || kind == '?' {
            input = old.as_deref().map(str::as_bytes);
            args.extend([
                "--no-index",
                "--",
                if input.is_some() { "-" } else { "/dev/null" },
                if current.is_some() {
                    &relative
                } else {
                    "/dev/null"
                },
            ]);
        } else {
            args.extend([&self.base, "--", path]);
        }
        let patch = text(git(&self.path, &args, input).await?)?;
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
