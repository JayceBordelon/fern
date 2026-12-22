//! Resolve all harness entry points the same way. A version comparison
//! preserves search order on ties and never runs a provider's login flow.
use super::*;
use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::os::unix::fs::MetadataExt;
use std::sync::{LazyLock, Mutex};

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
struct Version(u32, u32, u32);

impl Version {
    fn parse(s: &str) -> Option<Self> {
        s.split(|c: char| !c.is_ascii_digit() && c != '.')
            .find_map(|s| {
                let mut parts = s.split('.');
                let v = Self(
                    parts.next()?.parse().ok()?,
                    parts.next()?.parse().ok()?,
                    parts.next()?.parse().ok()?,
                );
                parts.next().is_none().then_some(v)
            })
    }
}

impl std::fmt::Display for Version {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}.{}.{}", self.0, self.1, self.2)
    }
}

fn minimum(harness: &str, model: &str) -> Option<Version> {
    (harness == "claude" && model.starts_with("claude-") && model.ends_with("-5-6"))
        .then_some(Version(2, 1, 354))
}

pub fn search_dirs(path: &OsStr, home: Option<&Path>) -> Vec<PathBuf> {
    let mut dirs = env::split_paths(path).collect::<Vec<_>>();
    if let Some(home) = home {
        dirs.push(home.join(".local/bin"));
        let nodes = env::var_os("NVM_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".nvm"))
            .join("versions/node");
        if let Ok(installs) = fs::read_dir(nodes) {
            let mut bins = installs
                .flatten()
                .map(|e| e.path().join("bin"))
                .collect::<Vec<_>>();
            bins.sort();
            dirs.extend(bins);
        }
    }
    dirs
}

pub(super) fn candidates(harness: &str, dirs: Vec<PathBuf>) -> Vec<PathBuf> {
    let mut seen = HashSet::new();
    dirs.into_iter()
        .map(|d| d.join(harness))
        .filter(|p| is_executable(p) && seen.insert(p.canonicalize().unwrap_or_else(|_| p.clone())))
        .collect()
}

// Keep the npm link's directory first so /usr/bin/env finds its matching node.
fn launch_path(exe: &Path, path: &OsStr) -> Result<OsString> {
    Ok(match exe.parent().filter(|dir| dir.is_absolute()) {
        Some(bin) => env::join_paths(
            std::iter::once(bin.to_owned()).chain(env::split_paths(path).filter(|p| p != bin)),
        )?,
        None => path.to_owned(),
    })
}

/// Use the same runtime for a selected harness and its version probe.
pub(crate) fn command(exe: &Path) -> Result<Command> {
    let mut cmd = Command::new(exe);
    let path = env::var_os("PATH").unwrap_or_default();
    cmd.env("PATH", launch_path(exe, &path)?);
    Ok(cmd)
}

// Refresh a cached result after an upgrade or a symlink change. Never cache
// failed probes. The lock is released before waiting for the child.
type Stamp = (u64, u64, i64, i64);
static CACHE: LazyLock<Mutex<HashMap<PathBuf, (Stamp, Version)>>> = LazyLock::new(Default::default);

async fn probe(exe: &Path, path: &OsStr) -> Option<Version> {
    let md = fs::metadata(exe).ok()?;
    let stamp = (md.dev(), md.ino(), md.mtime(), md.mtime_nsec());
    if let Some((prior, v)) = CACHE.lock().unwrap().get(exe)
        && stamp == *prior
    {
        return Some(*v);
    }
    let mut command = Command::new(exe);
    clean_env(&mut command);
    command
        .env("PATH", launch_path(exe, path).ok()?)
        .arg("--version")
        .kill_on_drop(true)
        .stdin(Stdio::null());
    let out = command.output().await.ok()?;
    if !out.status.success() {
        return None;
    }
    let version = Version::parse(&String::from_utf8_lossy(&out.stdout))
        .or_else(|| Version::parse(&String::from_utf8_lossy(&out.stderr)))?;
    CACHE
        .lock()
        .unwrap()
        .insert(exe.to_owned(), (stamp, version));
    Some(version)
}

async fn select(
    harness: &str,
    model: &str,
    path: &OsStr,
    choices: Vec<PathBuf>,
) -> Result<PathBuf> {
    let first = choices
        .first()
        .with_context(|| format!("fern: {harness} is not installed (not found on PATH)"))?;
    let required = minimum(harness, model);
    if choices.len() == 1 && required.is_none() {
        return Ok(first.clone());
    }
    // A slow copy could be the newest one. Never fall back to PATH order or
    // suggest an upgrade based on an incomplete comparison.
    let versions = futures_util::future::try_join_all(choices.iter().map(|exe| async move {
        tokio::time::timeout(PROBE_TIMEOUT, probe(exe, path))
            .await
            .with_context(|| {
                format!(
                    "fern: unknown version for {}. The --version check timed out after {} seconds. Try again when the client is ready.",
                    exe.display(),
                    PROBE_TIMEOUT.as_secs()
                )
            })
    }))
    .await?;
    let mut chosen = first;
    let mut newest = None;
    for (exe, version) in choices.iter().zip(versions) {
        if version > newest {
            chosen = exe;
            newest = version;
        }
    }
    if let Some(min) = required
        && newest < Some(min)
    {
        let found = newest
            .map(|v| v.to_string())
            .unwrap_or_else(|| "an unknown version".to_string());
        bail!(
            "fern: {model} needs Claude Code {min} or later. Found {found} at {}. Update Claude Code and try again.",
            chosen.display()
        );
    }
    Ok(chosen.to_owned())
}

/// Whether any client of this harness is on the search path, without running one.
pub(crate) fn installed(harness: &str) -> bool {
    let path = env::var_os("PATH").unwrap_or_default();
    let home = env::var_os("HOME").map(PathBuf::from);
    !candidates(harness, search_dirs(&path, home.as_deref())).is_empty()
}

pub(crate) async fn need(harness: &str, model: &str) -> Result<PathBuf> {
    validate_harness(harness)?;
    let path = env::var_os("PATH").unwrap_or_default();
    let home = env::var_os("HOME").map(PathBuf::from);
    let choices = candidates(harness, search_dirs(&path, home.as_deref()));
    select(harness, model, &path, choices).await
}

pub struct DesktopHarness {
    pub exe: PathBuf,
    pub path: OsString,
}

/// An explicit client is the only candidate. Otherwise use Desktop's filtered
/// search path and never probe an executable supplied by the opened project.
pub async fn desktop(
    harness: &str,
    model: &str,
    exe: Option<&Path>,
    path: &OsStr,
    cwd: &Path,
) -> Result<DesktopHarness> {
    validate_harness(harness)?;
    let choices = if let Some(exe) = exe {
        if !is_executable(exe) {
            bail!("fern: the configured {harness} executable is unavailable.");
        }
        vec![exe.to_owned()]
    } else {
        let root = cwd.canonicalize()?;
        let home = env::home_dir()
            .and_then(|p| p.canonicalize().ok())
            .is_some_and(|home| home.starts_with(&root));
        let allowed = |p: &Path| {
            p.is_absolute()
                && p.canonicalize()
                    .is_ok_and(|real| home || !real.starts_with(&root))
        };
        let dirs = env::split_paths(path).filter(|p| allowed(p)).collect();
        candidates(harness, dirs)
            .into_iter()
            .filter(|p| allowed(p))
            .collect()
    };
    let exe = select(harness, model, path, choices).await?;
    Ok(DesktopHarness {
        path: launch_path(&exe, path)?,
        exe,
    })
}
