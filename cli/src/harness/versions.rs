//! Resolve all harness entry points the same way. A version comparison
//! preserves search order on ties and never runs a provider's login flow.
use super::*;
use std::collections::{HashMap, HashSet};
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

pub(super) fn candidates(
    harness: &str,
    path: &OsStr,
    preferred: Option<&Path>,
    home: Option<PathBuf>,
) -> Vec<PathBuf> {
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
    let mut seen = HashSet::new();
    preferred
        .iter()
        .map(|p| p.to_path_buf())
        .chain(dirs.into_iter().map(|d| d.join(harness)))
        .filter(|p| is_executable(p) && seen.insert(p.canonicalize().unwrap_or_else(|_| p.clone())))
        .collect()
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
        .env("PATH", path)
        .arg("--version")
        .kill_on_drop(true)
        .stdin(Stdio::null());
    let out = tokio::time::timeout(Duration::from_secs(3), command.output())
        .await
        .ok()?
        .ok()?;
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
    let versions = futures_util::future::join_all(choices.iter().map(|exe| probe(exe, path))).await;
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
            "fern: {model} requires Claude Code {min} or later. Found {found} at {}. Update Claude Code and try again.",
            chosen.display()
        );
    }
    Ok(chosen.to_owned())
}

pub(super) async fn resolve(
    harness: &str,
    model: &str,
    path: &OsStr,
    preferred: Option<&Path>,
) -> Result<PathBuf> {
    validate_harness(harness)?;
    let choices = candidates(
        harness,
        path,
        preferred,
        env::var_os("HOME").map(PathBuf::from),
    );
    select(harness, model, path, choices).await
}

pub(crate) async fn need(harness: &str, model: &str) -> Result<PathBuf> {
    resolve(
        harness,
        model,
        &env::var_os("PATH").unwrap_or_default(),
        None,
    )
    .await
}

// Desktop's stream preparer is synchronous and can run inside a Tokio
// runtime. Keep its public interface and bound probes on a separate thread.
pub(super) fn desktop(harness: &str, model: &str, exe: &Path) -> Result<PathBuf> {
    std::thread::scope(|scope| {
        scope
            .spawn(|| {
                tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()?
                    .block_on(resolve(
                        harness,
                        model,
                        &env::var_os("PATH").unwrap_or_default(),
                        Some(exe),
                    ))
            })
            .join()
            .map_err(|_| anyhow!("fern: could not inspect the {harness} installation"))?
    })
}
