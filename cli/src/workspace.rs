//! Run directories belong to Heldout. The lead's checkout and repos/ never do.
use crate::{
    config_dir,
    failures::{self, git},
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    env, fs,
    io::{ErrorKind, Read},
    path::{Path, PathBuf},
    time::{Duration, SystemTime},
};
use tokio::process::Command;
use tokio_util::sync::CancellationToken;

mod copy;
mod folder;
pub(crate) use folder::{Crew, Folder, clean, delete, folders, repository, restore, worktree};
use folder::{garbage, put_back};

const MARKER: &str = ".heldout-run";
/// Agents have their branches below the first name. Git keeps none there in a repository with a branch of that
/// very name, so they go below the second one.
const BRANCHES: [&str; 2] = ["heldout", "heldout-agents"];
const RETENTION: Duration = Duration::from_secs(7 * 86400);

pub(crate) fn config() -> Result<serde_json::Map<String, Value>> {
    match fs::read(config_dir().join("config.json")) {
        Ok(bytes) => Ok(serde_json::from_slice(&bytes).context("Invalid config.json")?),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(Default::default()),
        Err(e) => Err(e.into()),
    }
}

pub fn set_root(path: &Path) -> Result<PathBuf> {
    let root = initialize(path)?;
    configure("workspace", json!(root))?;
    Ok(root)
}

pub(crate) fn configure(key: &str, value: Value) -> Result<()> {
    let mut options = config()?;
    options.insert(key.into(), value);
    let dir = config_dir();
    fs::create_dir_all(&dir)?;
    let file = tempfile::NamedTempFile::new_in(&dir)?;
    serde_json::to_writer_pretty(&file, &options)?;
    file.persist(dir.join("config.json"))?;
    Ok(())
}

fn initialize(path: &Path) -> Result<PathBuf> {
    ensure!(
        !path.as_os_str().is_empty(),
        "Choose a workspace directory."
    );
    fs::create_dir_all(path)?;
    let root = path.canonicalize()?;
    ensure!(
        root.parent().is_some(),
        "Choose a workspace below the filesystem root."
    );
    for name in ["runs", "repos"] {
        directory(&root.join(name))?;
    }
    Ok(root)
}

fn directory(path: &Path) -> Result<bool> {
    use std::os::unix::fs::DirBuilderExt;
    match fs::DirBuilder::new().mode(0o700).create(path) {
        Ok(()) => Ok(true),
        Err(e) if e.kind() == ErrorKind::AlreadyExists && path.symlink_metadata()?.is_dir() => {
            Ok(false)
        }
        Err(e) => Err(e).with_context(|| format!("Cannot create directory {}", path.display())),
    }
}

pub fn root() -> Result<PathBuf> {
    // Tests delete folders, and an agent of Heldout runs them with the workspace that it works in.
    if !cfg!(test)
        && let Some(path) = env::var_os("HELDOUT_WORKSPACE")
    {
        return initialize(Path::new(&path));
    }
    if let Some(value) = config()?.get("workspace") {
        return initialize(Path::new(
            value.as_str().context("Invalid workspace in config.json")?,
        ));
    }
    let home = if cfg!(test) {
        config_dir()
    } else {
        PathBuf::from(env::var_os("HOME").context("HOME is not set")?)
    };
    initialize(&home.join("Heldout/workspace"))
}

pub(crate) fn valid_run(run: &str) -> bool {
    (1..=190).contains(&run.len())
        && run
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

/// Every name that the branch of an agent can have. A repository can change while a run goes on, so its agents
/// can have different ones.
fn branches(run: &str, id: &str) -> [String; 2] {
    BRANCHES.map(|under| format!("{under}/{run}/{id}"))
}

/// Whether an earlier agent left a branch that this one would have.
pub(crate) async fn has_agent_branch(cwd: &str, run: &str, id: &str) -> bool {
    let [usual, other] = branches(run, id);
    has_branch(cwd, &usual).await || has_branch(cwd, &other).await
}

async fn has_branch(cwd: &str, name: &str) -> bool {
    let head = format!("refs/heads/{name}");
    git(cwd, &["show-ref", "--verify", "--quiet", &head])
        .await
        .is_ok()
}

pub(crate) fn run_dir(run: &str) -> Result<PathBuf> {
    ensure!(valid_run(run), "Invalid workspace run id.");
    let path = root()?.join("runs").join(run);
    if directory(&path)? {
        fs::write(path.join(MARKER), run)?;
    } else {
        ensure!(managed(&path), "Run directory is not managed by Heldout.");
    }
    prepare_caches(&path)?;
    Ok(path)
}

pub(crate) fn prepare_caches(path: &Path) -> Result<()> {
    ensure!(managed(path), "Run directory is not managed by Heldout.");
    directory(&path.join("tmp"))?;
    Ok(())
}

fn managed(path: &Path) -> bool {
    is_dir(path)
        && path.file_name().and_then(|v| v.to_str()).is_some_and(|id| {
            valid_run(id)
                && path
                    .join(MARKER)
                    .symlink_metadata()
                    .is_ok_and(|m| m.is_file() && m.len() == id.len() as u64)
                && fs::read_to_string(path.join(MARKER)).is_ok_and(|v| v == id)
        })
}

pub(crate) fn environment(command: &mut Command, dir: &Path) {
    command
        .env_remove("CARGO_TARGET_DIR")
        .env_remove("CARGO_BUILD_TARGET_DIR")
        .env("TMPDIR", dir.join("tmp"))
        .env("CLAUDE_CODE_TMPDIR", dir.join("tmp"));
}

pub(crate) fn own(task: &str, args: &Value) -> Result<bool> {
    match args.get("workspace") {
        None => Ok(matches!(
            task,
            "implement" | "implement_hard" | "long_horizon"
        )),
        Some(v) if v == "own" => Ok(true),
        Some(v) if v == "shared" => Ok(false),
        _ => bail!("Choose workspace own or shared."),
    }
}

/// Whether a stored task works apart from the folder it was queued in.
pub(crate) fn apart(task: &crate::store::tasks::Task) -> Result<bool> {
    let args = match &task.workspace {
        Some(workspace) => serde_json::json!({"workspace":workspace}),
        None => serde_json::json!({}),
    };
    own(&task.kind, &args)
}

/// Opens a directory and proves it is the one `dir` names, with no link anywhere on the way.
/// A process that starts in the returned handle is there whatever is renamed afterwards.
pub(crate) fn pin(dir: &str) -> Result<std::fs::File> {
    use std::os::unix::fs::OpenOptionsExt;
    // Whoever owns the parent directory can put anything at this name. Only a directory may
    // open, so a pipe there cannot hold the dispatcher until somebody writes to it.
    let handle = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NONBLOCK)
        .open(dir)
        .context("The workspace was removed or is not a directory.")?;
    ensure!(
        real_path(&handle)? == Path::new(dir),
        "{dir} moved or became a link, so a restricted agent cannot run there."
    );
    Ok(handle)
}

/// Where an open file really is now.
#[cfg(target_os = "macos")]
fn real_path(file: &std::fs::File) -> Result<std::path::PathBuf> {
    use std::os::{fd::AsRawFd, unix::ffi::OsStringExt};
    let mut path = vec![0u8; libc::PATH_MAX as usize];
    // SAFETY: F_GETPATH writes at most PATH_MAX bytes, ending in a zero, into the buffer.
    let found = unsafe { libc::fcntl(file.as_raw_fd(), libc::F_GETPATH, path.as_mut_ptr()) };
    ensure!(found != -1, std::io::Error::last_os_error());
    path.truncate(path.iter().position(|&b| b == 0).unwrap_or_default());
    Ok(std::ffi::OsString::from_vec(path).into())
}

#[cfg(not(target_os = "macos"))]
fn real_path(file: &std::fs::File) -> Result<std::path::PathBuf> {
    use std::os::fd::AsRawFd;
    Ok(std::fs::read_link(format!(
        "/proc/self/fd/{}",
        file.as_raw_fd()
    ))?)
}

pub(crate) struct Place {
    pub path: String,
    pub branch: Option<String>,
    pub base: Option<String>,
    pub note: Option<String>,
    setup: Setup,
}

enum Setup {
    Shared,
    Worktree,
    Copy(copy::Project),
}

impl Place {
    pub async fn plan(lead: &str, run_dir: &Path, id: &str, own: bool) -> Result<Self> {
        let cwd = tokio::fs::canonicalize(lead)
            .await
            .context("Cannot open the Orchestrator's directory.")?;
        ensure!(cwd.is_dir(), "Choose an Orchestrator directory.");
        let lead = cwd.to_str().context("Workspace must be UTF-8")?;
        let in_repo = cwd.join(".git").exists()
            || git(lead, &["rev-parse", "--is-inside-work-tree"])
                .await
                .is_ok_and(|v| v == "true");
        let base = if in_repo {
            let head = git(lead, &["rev-parse", "--verify", "HEAD^{commit}"]).await;
            if own {
                Some(head.context(
                    "The repository needs an initial commit before starting a worktree.",
                )?)
            } else {
                head.ok()
            }
        } else {
            None
        };
        if !own {
            let branch = if in_repo {
                git(lead, &["symbolic-ref", "--short", "HEAD"]).await.ok()
            } else {
                None
            };
            return Ok(Self {
                path: lead.into(),
                branch,
                base,
                note: None,
                setup: Setup::Shared,
            });
        }
        let path = run_dir.join(id);
        let path = path.to_str().context("Workspace must be UTF-8")?;
        ensure!(
            tokio::fs::symlink_metadata(path)
                .await
                .is_err_and(|e| e.kind() == ErrorKind::NotFound),
            "Worker directory already exists."
        );
        if base.is_some() {
            let run = run_dir.file_name().unwrap().to_str().unwrap();
            let [usual, other] = branches(run, id);
            let taken = has_branch(lead, BRANCHES[0]).await;
            return Ok(Self {
                path: path.into(),
                branch: Some(if taken { other } else { usual }),
                base,
                note: None,
                setup: Setup::Worktree,
            });
        }
        let source = cwd.clone();
        let dest = PathBuf::from(path);
        let project = tokio::task::spawn_blocking(move || copy::project(&source, &dest)).await??;
        let note = if project.is_some() {
            crate::prompts::fill(
                include_str!("../../prompts/workspace-copy.txt"),
                &[("HELDOUT_LEAD", lead), ("HELDOUT_PATH", path)],
            )
        } else {
            crate::prompts::fill(
                include_str!("../../prompts/workspace-shared.txt"),
                &[("HELDOUT_LEAD", lead)],
            )
        };
        Ok(Self {
            path: if project.is_some() { path } else { lead }.into(),
            branch: None,
            base: None,
            note: Some(note),
            setup: project.map_or(Setup::Shared, Setup::Copy),
        })
    }

    pub fn shared(&self) -> bool {
        matches!(self.setup, Setup::Shared)
    }

    /// Makes the workspace, unless `stop` ends that.
    pub async fn create(&self, lead: &str, stop: &CancellationToken) -> Result<()> {
        match &self.setup {
            Setup::Shared => Ok(()),
            Setup::Copy(project) => project.install(Path::new(&self.path)),
            Setup::Worktree => {
                let branch = self.branch.as_deref().unwrap();
                let base = self.base.as_deref().unwrap();
                // Claim the branch first so a failed checkout can never delete a preexisting one.
                git(lead, &["branch", branch, base]).await?;
                let added = failures::checkout(lead, &self.path, branch, stop).await;
                let made = match added {
                    Ok(()) => folder::remember(Path::new(&self.path)).await,
                    Err(e) => Err(e),
                };
                match made {
                    Ok(()) => Ok(()),
                    Err(e) => Err(self.rollback(lead, e).await),
                }
            }
        }
    }

    pub async fn rollback(&self, lead: &str, error: anyhow::Error) -> anyhow::Error {
        match self.discard(lead).await {
            Ok(()) => error,
            Err(e) => error.context(format!("Could not clean up {} ({e})", self.path)),
        }
    }

    async fn discard(&self, lead: &str) -> Result<()> {
        match self.setup {
            Setup::Shared => {}
            Setup::Copy(_) => {
                let path = PathBuf::from(&self.path);
                tokio::task::spawn_blocking(move || copy::remove_unchanged(&path)).await??;
            }
            Setup::Worktree => {
                let branch = self.branch.as_deref().unwrap();
                if Path::new(&self.path).try_exists()?
                    && git(&self.path, &["symbolic-ref", "--short", "HEAD"])
                        .await
                        .is_ok_and(|head| head == branch)
                {
                    folder::abandon(lead, Path::new(&self.path)).await?;
                }
                folder::forget(Path::new(&self.path));
                let name = format!("refs/heads/{branch}");
                let base = self.base.as_deref().unwrap();
                git(lead, &["update-ref", "-d", &name, base]).await?;
            }
        }
        Ok(())
    }
}

/// Whether something has this name, be it a link that leads nowhere.
fn present(path: &Path) -> bool {
    path.symlink_metadata().is_ok()
}

/// Whether this is a directory and not a link to one.
fn is_dir(path: &Path) -> bool {
    path.symlink_metadata().is_ok_and(|m| m.is_dir())
}

fn is_worker(name: &str) -> bool {
    name.strip_prefix('w')
        .is_some_and(|n| n.parse::<u64>().is_ok())
}

/// Scratch work in `tmp` stays as long as an agent of the run still has its directory.
fn has_worker(path: &Path) -> Result<bool> {
    for entry in fs::read_dir(path)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        // One that is being checked is set aside for a moment.
        if is_worker(name.trim_start_matches(".old-")) && entry.file_type()?.is_dir() {
            return Ok(true);
        }
    }
    Ok(false)
}

pub(crate) fn disconnect(path: &Path, shutting_down: bool) -> Result<()> {
    if managed(path) {
        // Even a long-lived run needs time to reconnect before the next sweep.
        fs::File::open(path.join(MARKER))?.set_modified(SystemTime::now())?;
        if shutting_down || has_worker(path)? {
            return Ok(());
        }
        let tmp = path.join("tmp");
        if is_dir(&tmp) {
            let old = path.join(format!(".tmp-{}", uuid::Uuid::new_v4()));
            fs::rename(tmp, &old)?;
            tokio::task::spawn_blocking(move || fs::remove_dir_all(old));
        }
    }
    Ok(())
}

/// The first line of the file that build tools put in a folder they can make again.
const CACHE_TAG: &str = "Signature: 8a477f597d28d172789f06886806bc55";

/// Whether a build makes this ignored path again. It makes folders, and the tag in them is a file.
/// Agents link the `node_modules` of another checkout, and only that link goes.
fn build_output(path: &Path) -> bool {
    let tagged = || {
        let mut start = [0; CACHE_TAG.len()];
        copy::open_file(&path.join("CACHEDIR.TAG"))
            .is_ok_and(|mut tag| tag.read_exact(&mut start).is_ok())
            && start == CACHE_TAG.as_bytes()
    };
    let link = || path.symlink_metadata().is_ok_and(|m| m.is_symlink());
    match path.ends_with("node_modules") {
        true => is_dir(path) || link(),
        false => is_dir(path) && tagged(),
    }
}

/// Only expire directories with our marker. If a folder has to stay, leave it and report it instead
/// of recursively deleting the run.
pub(crate) async fn prune(
    root: &Path,
    now: SystemTime,
    active: impl Fn(&str) -> bool,
    crew: &impl Crew,
) -> Result<Vec<String>> {
    let mut kept = vec![];
    let mut runs = tokio::fs::read_dir(root.join("runs")).await?;
    while let Some(entry) = runs.next_entry().await? {
        let path = entry.path();
        if !managed(&path) {
            continue;
        }
        let run = entry.file_name().into_string().unwrap();
        if active(&run) {
            // Another Heldout with the same workspace can only see how old the marker is.
            fs::File::open(path.join(MARKER))?.set_modified(SystemTime::now())?;
            continue;
        }
        let age = now
            .duration_since(path.join(MARKER).metadata()?.modified()?)
            .unwrap_or_default();
        if age < RETENTION {
            continue;
        }
        put_back(&path)?;
        let mut children = tokio::fs::read_dir(&path).await?;
        let mut retain = false;
        let mut rest = Vec::new();
        while let Some(child) = children.next_entry().await? {
            let name = child.file_name().to_string_lossy().into_owned();
            if name == MARKER || folder::is_origin(&child.path()) {
                continue;
            }
            if let Some(id) = name.strip_suffix(".copy").filter(|id| is_worker(id)) {
                if !is_dir(&path.join(id)) && present(&child.path()) {
                    retain = true;
                }
                continue;
            }
            let worker = is_worker(&name);
            if !child.file_type().await?.is_dir()
                || !(worker || name == "tmp" || folder::is_garbage(&child.path()))
            {
                retain = true;
                continue;
            }
            if worker {
                let dir = child.path();
                let label = dir.display().to_string();
                let removed = if !present(&dir.with_extension("copy")) {
                    match fs::remove_dir(&dir) {
                        // It was empty.
                        Ok(()) => Ok(()),
                        Err(_) => clean(&dir, &mut rest, crew).await,
                    }
                } else if let Err(e) = crew.free(&run, &name, &dir).await {
                    Err(e)
                } else {
                    let dir = dir.clone();
                    tokio::task::spawn_blocking(move || copy::remove_unchanged(&dir)).await?
                };
                if let Err(e) = removed {
                    kept.push(format!("{label} ({e})"));
                    retain = true;
                }
            } else {
                match tokio::fs::remove_dir_all(child.path()).await {
                    // `disconnect` or another daemon deleted it since it was listed.
                    Err(e) if e.kind() == ErrorKind::NotFound => {}
                    removed => removed?,
                }
            }
        }
        let _ = delete(rest).await;
        if !retain {
            // Until here a message can still bring a folder back.
            for entry in fs::read_dir(&path)? {
                let file = entry?.path();
                if folder::is_origin(&file) {
                    fs::remove_file(file)?;
                }
            }
            tokio::fs::remove_file(path.join(MARKER)).await?;
            tokio::fs::remove_dir(path).await?;
        }
    }
    Ok(kept)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;
    use tokio::sync::{Mutex, MutexGuard};

    /// Needs no folder. At one of its calls it does something first, as an agent or a user could.
    #[derive(Default)]
    struct Nobody {
        lock: Mutex<()>,
        calls: std::sync::atomic::AtomicUsize,
        act: Option<(usize, Act)>,
    }

    type Act = Box<dyn Fn() -> Result<()> + Send + Sync>;

    impl Crew for Nobody {
        async fn free(&self, _: &str, _: &str, _: &Path) -> Result<MutexGuard<'_, ()>> {
            let call = 1 + self.calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            if let Some((when, act)) = &self.act
                && *when == call
            {
                act()?;
            }
            Ok(self.lock.lock().await)
        }
    }

    /// Every file below `dir` with what is in it.
    fn files(dir: &Path) -> Result<BTreeMap<PathBuf, Vec<u8>>> {
        let (mut files, mut dirs) = (BTreeMap::new(), vec![dir.to_owned()]);
        while let Some(next) = dirs.pop() {
            for entry in fs::read_dir(next)? {
                let entry = entry?;
                if entry.file_type()?.is_dir() {
                    dirs.push(entry.path());
                } else {
                    let name = entry.path().strip_prefix(dir)?.to_owned();
                    let link = fs::read_link(entry.path());
                    let link = link.map(|to| to.into_os_string().into_encoded_bytes());
                    files.insert(name, link.or_else(|_| fs::read(entry.path()))?);
                }
            }
        }
        Ok(files)
    }

    #[test]
    fn options_and_config_preserve_other_settings() -> Result<()> {
        for task in ["implement", "implement_hard", "long_horizon"] {
            assert!(own(task, &json!({}))?);
            assert!(!own(task, &json!({"workspace":"shared"}))?);
        }
        for task in ["explore", "review", "quick", "research"] {
            assert!(!own(task, &json!({}))?);
            assert!(own(task, &json!({"workspace":"own"}))?);
        }
        assert!(own("quick", &json!({"workspace":"other"})).is_err());
        let dir = tempfile::tempdir()?;
        fs::write(config_dir().join("config.json"), r#"{"min_free_gb":9}"#)?;
        let chosen = set_root(dir.path())?;
        assert_eq!(root()?, chosen);
        assert_eq!(config()?["min_free_gb"], 9);
        for id in ["", "..", "/etc", "r/../other"] {
            assert!(run_dir(id).is_err());
        }
        fs::create_dir(chosen.join("runs/manual"))?;
        assert!(run_dir("manual").is_err());
        Ok(())
    }

    #[tokio::test]
    async fn plain_directories_and_run_cleanup_leave_repos_and_other_runs_alone() -> Result<()> {
        let root = root()?;
        let run = run_dir("run1")?;
        let lead = root.join("repos");
        let shared = Place::plan(lead.to_str().unwrap(), &run, "w1", false).await?;
        assert_eq!(Path::new(&shared.path), lead);
        let own = Place::plan(&shared.path, &run, "w2", true).await?;
        own.create(&shared.path, &Default::default()).await?;
        assert_eq!(Path::new(&own.path), run.join("w2"));
        assert!(own.base.is_none() && own.branch.is_none());
        fs::write(run.join("tmp/cache"), "data")?;
        // A finished agent can still be read and resumed while its directory is there.
        disconnect(&run, false)?;
        assert!(run.join("tmp/cache").exists());
        fs::rename(run.join("w2"), root.join("gone"))?;
        disconnect(&run, false)?;
        assert!(!run.join("tmp").exists());
        fs::rename(root.join("gone"), run.join("w2"))?;
        let future = SystemTime::now() + RETENTION + Duration::from_secs(2);
        let crew = Nobody::default();
        prune(&root, future, |_| true, &crew).await?;
        prune(&root, SystemTime::now(), |_| false, &crew).await?;
        assert!(run.exists());
        prune(&root, future, |_| false, &crew).await?;
        assert!(lead.exists() && !run.exists());
        Ok(())
    }

    #[tokio::test]
    async fn folders_that_vanish_during_a_sweep_do_not_stop_it() -> Result<()> {
        let root = root()?;
        let run = run_dir("vanish")?;
        // Before and after the agents, in whatever order the file system lists them.
        let garbage = |numbers: std::ops::Range<u128>| {
            let path = |n| run.join(format!(".tmp-{}", uuid::Uuid::from_u128(n)));
            numbers.map(path).collect::<Vec<_>>()
        };
        for dir in garbage(0..10) {
            fs::create_dir(dir)?;
        }
        let source = root.join("repos");
        for id in ["w1", "w2", "w3", "w4", "w5", "w6"] {
            let place = Place::plan(source.to_str().unwrap(), &run, id, true).await?;
            place.create(&place.path, &Default::default()).await?;
        }
        for dir in garbage(10..20) {
            fs::create_dir(dir)?;
        }
        let all = [garbage(0..20), vec![run.join("tmp")]].concat();
        let vanish = move || {
            for dir in all.iter().filter(|dir| dir.exists()) {
                fs::remove_dir(dir)?;
            }
            Ok(())
        };
        let crew = Nobody {
            act: Some((1, Box::new(vanish))),
            ..Default::default()
        };
        let future = SystemTime::now() + RETENTION + Duration::from_secs(2);
        let kept = prune(&root, future, |_| false, &crew).await?;
        assert!(kept.is_empty() && !run.exists(), "{kept:?}");
        Ok(())
    }

    #[tokio::test]
    async fn project_copies_are_isolated_and_only_unchanged_copies_expire() -> Result<()> {
        let root = root()?;
        let run = run_dir("copies")?;
        let source = root.join("repos");
        let cwd = source.to_str().unwrap();
        fs::create_dir(source.join("src"))?;
        fs::write(source.join("src/main"), "original")?;
        fs::write(source.join("src/.git"), "gitdir: elsewhere")?;
        fs::write(source.join(".config"), "settings")?;
        std::os::unix::fs::symlink(&source, source.join("loop"))?;
        for dir in ["target", "src/node_modules", "dist", ".venv"] {
            fs::create_dir(source.join(dir))?;
        }
        for id in ["w1", "w2", "w3", "w4"] {
            let place = Place::plan(cwd, &run, id, true).await?;
            place.create(cwd, &Default::default()).await?;
            let note = place.note.unwrap();
            assert!(note.contains(cwd) && note.contains(&place.path));
            let copy = run.join(id);
            assert_eq!(fs::read_to_string(copy.join("src/main"))?, "original");
            assert_eq!(fs::read_to_string(copy.join(".config"))?, "settings");
            for skipped in [
                "target",
                "src/node_modules",
                "src/.git",
                "dist",
                ".venv",
                "loop",
            ] {
                assert!(!copy.join(skipped).exists());
            }
        }
        let edited = run.join("w2/src/main");
        let original_time = edited.metadata()?.modified()?;
        fs::write(&edited, "modified")?;
        fs::File::open(&edited)?.set_modified(original_time)?;
        fs::remove_file(run.join("w3/.config"))?;
        fs::create_dir(run.join("w4/build"))?;
        fs::create_dir(run.join("w5"))?;
        fs::write(run.join("w5/results"), "no baseline")?;
        let future = SystemTime::now() + RETENTION + Duration::from_secs(2);
        let kept = prune(&root, future, |_| false, &Nobody::default()).await?;
        assert_eq!(kept.len(), 4, "{kept:?}");
        for id in ["w2", "w3", "w4", "w5"] {
            assert!(run.join(id).is_dir() && kept.iter().any(|s| s.contains(id)));
        }
        assert!(!run.join("w1").exists() && !run.join("w1.copy").exists());
        assert_eq!(fs::read_to_string(source.join("src/main"))?, "original");
        Ok(())
    }

    #[tokio::test]
    async fn oversized_projects_are_shared_without_partial_copies() -> Result<()> {
        let source = root()?.join("repos");
        let run = run_dir("large")?;
        fs::File::create(source.join("big"))?.set_len(copy::MAX_BYTES + 1)?;
        let place = Place::plan(source.to_str().unwrap(), &run, "w1", true).await?;
        assert_eq!(Path::new(&place.path), source);
        assert!(place.note.unwrap().contains("share"));
        assert!(!run.join("w1").exists() && !run.join("w1.copy").exists());
        Ok(())
    }

    #[tokio::test]
    async fn linked_worktrees_start_at_head_and_pruning_protects_unmerged_or_dirty_work()
    -> Result<()> {
        let root = root()?;
        let dir = run_dir("test")?;
        let lead = root.join("repos");
        let cwd = lead.to_str().unwrap();
        git(cwd, &["init", "-b", "main"]).await?;
        // Without a commit there is nothing to start a worktree at. Sharing the folder works.
        let refused = Place::plan(cwd, &dir, "w1", true).await.err().unwrap();
        assert!(refused.to_string().contains("initial commit"), "{refused}");
        let shared = Place::plan(cwd, &dir, "w1", false).await?;
        assert_eq!((shared.path.as_str(), shared.base), (cwd, None));
        let commit = [
            "-c",
            "user.email=test@example.org",
            "-c",
            "user.name=Test",
            "commit",
            "--allow-empty",
            "-m",
            "fixture",
        ];
        git(cwd, &commit).await?;
        fs::write(lead.join("private"), "lead only")?;
        let first = Place::plan(cwd, &dir, "w1", true).await?;
        let second = Place::plan(cwd, &dir, "w2", true).await?;
        first.create(cwd, &Default::default()).await?;
        second.create(cwd, &Default::default()).await?;
        assert_eq!(first.base, second.base);
        assert_eq!(
            first.base.as_deref(),
            Some(git(cwd, &["rev-parse", "HEAD"]).await?.as_str())
        );
        assert_eq!(first.branch.as_deref(), Some("heldout/test/w1"));
        assert_ne!(first.branch, second.branch);
        assert!(!dir.join("w1/private").exists());
        // Git ignores these folders. Only what a build makes again may go without a word.
        fs::write(lead.join(".git/info/exclude"), "dist\nnode_modules\ntarget")?;
        fs::write(lead.join("tracked"), "one")?;
        git(cwd, &["add", "tracked"]).await?;
        git(cwd, &commit).await?;
        let other = root.join("other");
        fs::create_dir(&other)?;
        let elsewhere = other.to_str().unwrap();
        git(elsewhere, &["init", "-b", "main"]).await?;
        git(elsewhere, &commit).await?;

        // What each agent left behind, and why its folder stays, if it does.
        let cases: [(&[&str], &str); 24] = [
            (&["commit --allow-empty -m unmerged"], ""),
            (&["checkout --detach main"], ""),
            (&["> new"], "Uncommitted changes"),
            (&["> tracked"], "Uncommitted changes"),
            (&["> new", "add new"], "Uncommitted changes"),
            (&["> dist/review.html"], "not build output: dist/."),
            (&["> target/report.html"], "not build output: target/."),
            (&["> node_modules"], "not build output: node_modules."),
            (&["link node_modules"], ""),
            (
                &["> dist/review.html", "link dist/CACHEDIR.TAG"],
                "not build output: dist/.",
            ),
            (
                &["checkout --detach", "commit --allow-empty -m lost"],
                "detached at a commit",
            ),
            (
                &["checkout -b x", "branch -D heldout/test/ID"],
                "no longer exists",
            ),
            (&["worktree lock ."], "git worktree lock"),
            (
                &["update-index --skip-worktree tracked", "> tracked"],
                "tracked is marked",
            ),
            (
                &["update-index --assume-unchanged tracked", "> tracked"],
                "tracked is marked",
            ),
            (
                &[
                    "-c protocol.file.allow=always submodule add OTHER sub",
                    "commit -m sub",
                ],
                "initialized submodule",
            ),
            // One without an entry in .gitmodules, and one that left only its own repository.
            (
                &[
                    "init sub",
                    "-C sub commit --allow-empty -m inner",
                    "add sub",
                    "commit -m sub",
                ],
                "initialized submodule",
            ),
            (
                &[
                    "-c protocol.file.allow=always submodule add OTHER sub",
                    "commit -m sub",
                    "submodule deinit -f sub",
                ],
                "repository of a submodule",
            ),
            (&["> .git"], "Git cannot read"),
            (&["run sleep 60"], "working directory here: sleep"),
            // Heldout's own, which only reads there.
            (&["run git cat-file --batch"], ""),
            (&["from OTHER"], "Git cannot read"),
            (&["plain", "init", "> new"], "a separate repository"),
            (&["plain", "> new"], "Not a git worktree"),
        ];
        let id = |n: usize| format!("w{}", n + 1);
        let mut left = Vec::new();
        let mut programs = Vec::new();
        for (n, (steps, _)) in cases.iter().enumerate() {
            let folder = dir.join(id(n));
            let path = folder.to_str().unwrap();
            match steps[0] {
                "plain" => fs::create_dir(&folder)?,
                "from OTHER" => {
                    let place = Place::plan(elsewhere, &dir, &id(n), true).await?;
                    place.create(elsewhere, &Default::default()).await?;
                }
                _ if n > 1 => {
                    Place::plan(cwd, &dir, &id(n), true)
                        .await?
                        .create(cwd, &Default::default())
                        .await?
                }
                _ => {
                    git(path, &["merge", "--ff-only", "main"]).await?;
                }
            }
            for step in *steps {
                let step = step.replace("ID", &id(n)).replace("OTHER", elsewhere);
                if let Some(file) = step.strip_prefix("> ") {
                    let file = folder.join(file);
                    fs::create_dir_all(file.parent().unwrap())?;
                    fs::write(file, "the only copy")?;
                } else if let Some(link) = step.strip_prefix("link ") {
                    let to = root.join("linked").join(link);
                    if link == "node_modules" {
                        fs::create_dir_all(&to)?;
                        fs::write(to.join("left-pad.js"), "the only copy")?;
                    } else {
                        fs::create_dir_all(to.parent().unwrap())?;
                        fs::write(&to, CACHE_TAG)?;
                    }
                    std::os::unix::fs::symlink(to, folder.join(link))?;
                } else if let Some(line) = step.strip_prefix("run ") {
                    let (program, args) = line.split_once(' ').unwrap();
                    let mut program = Command::new(program);
                    program.args(args.split(' ')).current_dir(&folder);
                    program
                        .stdin(std::process::Stdio::piped())
                        .kill_on_drop(true);
                    programs.push(program.stdout(std::process::Stdio::null()).spawn()?);
                } else if step != "plain" && !step.starts_with("from") {
                    let user = ["-c", "user.email=t@example.org", "-c", "user.name=T"];
                    let args: Vec<_> = user.into_iter().chain(step.split(' ')).collect();
                    git(path, &args).await?;
                }
            }
            if folder.join(".git").exists() {
                for (file, text) in [
                    ("node_modules/left-pad.js", ""),
                    ("target/CACHEDIR.TAG", CACHE_TAG),
                    ("target/debug/app", ""),
                ] {
                    // Two cases have something there that only looks like build output.
                    let taken = match file.starts_with("node") {
                        true => folder.join("node_modules").exists(),
                        false => folder.join("target/report.html").exists(),
                    };
                    if !taken {
                        let file = folder.join(file);
                        fs::create_dir_all(file.parent().unwrap())?;
                        fs::write(file, text)?;
                    }
                }
            }
            left.push(files(&folder)?);
        }
        fs::rename(&other, root.join("moved"))?;
        fs::create_dir(dir.join("w99"))?;

        let crew = Nobody::default();
        let future = SystemTime::now() + RETENTION + Duration::from_secs(9);
        let kept = prune(&root, future, |_| false, &crew).await?;
        assert!(!dir.join("w99").exists(), "empty");
        for (n, (steps, why)) in cases.iter().enumerate() {
            let folder = dir.join(id(n));
            let line = kept
                .iter()
                .find(|line| line.contains(&format!("{} (", folder.display())));
            assert_eq!(line.is_none(), why.is_empty(), "{steps:?}: {kept:?}");
            if let Some(line) = line {
                assert!(line.contains(why), "{steps:?}: {line}");
                // Without Git or beside a running program nobody knows what a build made.
                let whole = why.contains("Git cannot")
                    || why.contains("Not a git")
                    || why.contains("working directory");
                let there = files(&folder)?;
                assert_eq!(
                    left[n] == there,
                    whole || folder.join(".git").is_dir(),
                    "{steps:?}"
                );
                for (file, text) in &left[n] {
                    let build = ["node_modules/left-pad.js", "target/debug/app"]
                        .iter()
                        .any(|build| file == Path::new(build));
                    assert!(
                        there.get(file) == Some(text) || build || file.ends_with("CACHEDIR.TAG"),
                        "{steps:?} lost {file:?}"
                    );
                }
                continue;
            }
            // All it held is on its branch, which stays and brings the folder back.
            assert!(!folder.exists(), "{steps:?}");
            restore(&folder, &Default::default()).await?;
            let mut before = left[n].clone();
            before.retain(|file, _| file.starts_with("tracked") || file.starts_with(".git"));
            assert_eq!(files(&folder)?, before, "{steps:?}");
            let branch = format!("heldout/test/{}", id(n));
            let head = git(
                folder.to_str().unwrap(),
                &["symbolic-ref", "--short", "HEAD"],
            );
            assert_eq!(head.await?, branch);
        }
        let linked = root.join("linked/node_modules/left-pad.js");
        assert_eq!(fs::read_to_string(linked)?, "the only copy");
        let log = git(cwd, &["log", "--format=%s", "heldout/test/w1"]).await?;
        assert!(log.contains("unmerged"));
        assert!(git(cwd, &["worktree", "list"]).await?.contains("test/w3"));

        for mut program in programs {
            program.kill().await?;
        }
        for (n, (steps, why)) in cases.iter().enumerate() {
            if !why.is_empty() && !steps[0].starts_with("run ") {
                fs::remove_dir_all(dir.join(id(n)))?;
            }
        }
        let kept = prune(&root, future, |_| false, &crew).await?;
        assert!(kept.is_empty(), "{kept:?}");
        assert!(!dir.exists());
        assert!(lead.join("private").exists());
        assert!(!git(cwd, &["worktree", "list"]).await?.contains("test/w1 "));
        Ok(())
    }

    /// A run with a worktree `w1`, whose repository is `repos/<run>`.
    async fn worktree(run: &str) -> Result<(PathBuf, String)> {
        let lead = root()?.join("repos").join(run);
        fs::create_dir(&lead)?;
        let cwd = lead.to_str().unwrap();
        git(cwd, &["init", "-b", "main"]).await?;
        fs::write(lead.join("tracked"), "one")?;
        git(cwd, &["add", "tracked"]).await?;
        let user = ["-c", "user.email=t@example.org", "-c", "user.name=T"];
        git(cwd, &[&user[..], &["commit", "-m", "fixture"]].concat()).await?;
        let place = Place::plan(cwd, &run_dir(run)?, "w1", true).await?;
        place.create(cwd, &Default::default()).await?;
        Ok((place.path.into(), cwd.into()))
    }

    #[tokio::test]
    async fn a_cleanup_that_is_interrupted_leaves_a_whole_folder_or_none() -> Result<()> {
        type Event = fn(&Path) -> Result<()>;
        // What happens at the first call, just before the folder is set aside, or at the second,
        // after it was checked there. Then why it stays and what a user finds in it.
        let cases: [(&str, usize, Event, &str); 6] = [
            ("quiet", 9, |_| Ok(()), ""),
            (
                "edited",
                1,
                |dir| Ok(fs::write(dir.join("tracked"), "two")?),
                "Uncommitted changes",
            ),
            (
                "written",
                2,
                |dir| {
                    // A message took it back, and its agent wrote at once.
                    fs::rename(folder::old(dir), dir)?;
                    Ok(fs::write(dir.join("tracked"), "two")?)
                },
                "The agent resumed",
            ),
            ("needed", 2, |_| bail!("Open in the viewer."), "Open in"),
            (
                "stuck",
                1,
                |dir| permit(dir.parent().unwrap(), 0o500),
                "could not be renamed",
            ),
            ("busy", 1, |_| bail!("w1 is not finished."), "not finished"),
        ];
        for (run, call, act, why) in cases {
            let (dir, _) = worktree(run).await?;
            let there = dir.clone();
            let crew = Nobody {
                act: Some((call, Box::new(move || act(&there)))),
                ..Default::default()
            };
            let mut rest = Vec::new();
            let cleaned = clean(&dir, &mut rest, &crew).await;
            permit(dir.parent().unwrap(), 0o700)?;
            assert_eq!(cleaned.is_ok(), why.is_empty(), "{run}: {cleaned:?}");
            if let Err(e) = cleaned {
                assert!(e.to_string().contains(why), "{run}: {e}");
                assert!(rest.is_empty() && !folder::old(&dir).exists(), "{run}");
                let edited = matches!(run, "edited" | "written");
                let text = if edited { "two" } else { "one" };
                assert_eq!(fs::read_to_string(dir.join("tracked"))?, text, "{run}");
                assert_eq!(
                    git(dir.to_str().unwrap(), &["status", "--porcelain"])
                        .await?
                        .is_empty(),
                    !edited
                );
            } else {
                assert!(!dir.exists() && rest.len() == 1);
            }
        }

        // The daemon died while a folder was set aside, and in the middle of a deletion.
        let aside = run_dir("needed")?.join("w1");
        fs::rename(&aside, folder::old(&aside))?;
        let half = run_dir("quiet")?.join(format!(".tmp-{}", uuid::Uuid::nil()));
        fs::create_dir_all(half.join("locked"))?;
        fs::write(half.join("locked/file"), "")?;
        permit(&half.join("locked"), 0o500)?;
        let (found, rest) = folders(&root()?)?;
        assert!(found.iter().any(|f| f.dir == aside) && files(&aside)?.len() == 2);
        assert!(!found.iter().any(|f| f.run == "quiet"));
        assert_eq!(rest.len(), 2, "{rest:?}");
        // What cannot be deleted now is found again.
        delete(rest).await?;
        assert!(!half.join("file").exists() && half.exists());
        permit(&half.join("locked"), 0o700)?;
        delete(folders(&root()?)?.1).await?;
        assert!(folders(&root()?)?.1.is_empty());
        Ok(())
    }

    #[tokio::test]
    async fn a_cleanup_leaves_what_others_put_under_its_names() -> Result<()> {
        let original = root()?.join("original");
        fs::write(&original, "the only copy")?;
        // What somebody put beside the worktree `w1`, and whether that keeps the worktree.
        let cases = [
            ("link", "w1.repo", true),
            ("file", "w1.repo", true),
            ("file", "w2.repo", false),
            ("folder", "w2.repo", false),
            ("dangling", "w1.copy", true),
            ("file", ".old-w2", false),
            ("link", ".old-w2", false),
            ("folder", ".tmp-notes", false),
        ];
        let mut made = Vec::new();
        for (n, (kind, name, keeps)) in cases.into_iter().enumerate() {
            let (dir, _) = worktree(&format!("other{n}")).await?;
            let path = dir.with_file_name(name);
            if name == "w1.repo" {
                fs::remove_file(&path)?;
            }
            match kind {
                "link" => std::os::unix::fs::symlink(&original, &path)?,
                "dangling" => std::os::unix::fs::symlink("nowhere", &path)?,
                "file" => fs::write(&path, "the only copy")?,
                _ => {
                    fs::create_dir(&path)?;
                    fs::write(path.join("notes"), "the only copy")?;
                }
            }
            let kind = path.symlink_metadata()?.file_type();
            made.push((dir, path, kind, keeps));
        }
        let future = SystemTime::now() + RETENTION + Duration::from_secs(2);
        prune(&root()?, future, |_| false, &Nobody::default()).await?;
        delete(folders(&root()?)?.1).await?;
        assert_eq!(fs::read_to_string(&original)?, "the only copy");
        for (dir, path, kind, keeps) in made {
            let name = path.display();
            let there = path.symlink_metadata().map(|m| m.file_type());
            assert_eq!(there.ok(), Some(kind), "{name}");
            let file = if kind.is_dir() {
                path.join("notes")
            } else {
                path.clone()
            };
            if file.exists() {
                assert_eq!(fs::read_to_string(file)?, "the only copy", "{name}");
            }
            assert_eq!(dir.exists(), keeps, "{name}");
            assert!(managed(dir.parent().unwrap()), "{name}");
        }
        Ok(())
    }

    fn permit(path: &Path, mode: u32) -> Result<()> {
        use std::os::unix::fs::PermissionsExt;
        Ok(fs::set_permissions(path, fs::Permissions::from_mode(mode))?)
    }

    #[tokio::test]
    async fn a_folder_comes_back_only_from_its_own_branch_and_over_nothing() -> Result<()> {
        // How it went or what happened since, and why it cannot come back, if it cannot.
        for (run, why) in [
            ("by-hand", ""),
            ("aside", ""),
            ("inside", ""),
            ("branch-gone", "not a valid ref"),
            ("branch-used", "already"),
            ("moved", "No such file"),
            ("occupied", "not empty"),
        ] {
            let (dir, repo) = worktree(run).await?;
            let mut cwd = dir.clone();
            match run {
                "aside" => fs::rename(&dir, folder::old(&dir))?,
                _ => fs::remove_dir_all(&dir)?,
            }
            match run {
                "inside" => cwd = dir.join("src"),
                "branch-gone" => {
                    git(
                        &repo,
                        &["update-ref", "-d", "refs/heads/heldout/branch-gone/w1"],
                    )
                    .await?;
                }
                "branch-used" => {
                    git(&repo, &["worktree", "prune"]).await?;
                    git(&repo, &["checkout", "heldout/branch-used/w1"]).await?;
                }
                "moved" => fs::rename(&repo, format!("{repo}-new"))?,
                "occupied" => {
                    fs::create_dir(&dir)?;
                    fs::write(dir.join("mine"), "a user put it here")?;
                }
                _ => {}
            }
            let back = restore(&cwd, &Default::default()).await;
            assert_eq!(back.is_ok(), why.is_empty(), "{run}: {back:?}");
            if let Err(e) = back {
                assert!(format!("{e:#}").contains(why), "{run}: {e:#}");
                assert_eq!(dir.exists(), run == "occupied", "{run}");
                continue;
            }
            assert_eq!(fs::read_to_string(dir.join("tracked"))?, "one", "{run}");
        }
        assert!(run_dir("occupied")?.join("w1/mine").exists());
        let outside = root()?.join("repos");
        let back = restore(&outside, &Default::default()).await;
        assert!(back.is_err());
        Ok(())
    }

    #[tokio::test]
    async fn agents_work_beside_a_branch_that_has_the_name_of_theirs() -> Result<()> {
        let (first, repo) = worktree("taken").await?;
        let run = run_dir("taken")?;
        let heads = async || git(&repo, &["for-each-ref", "refs/heads"]).await;
        let head = async |dir: &Path| {
            git(dir.to_str().unwrap(), &["symbolic-ref", "--short", "HEAD"]).await
        };
        // Git takes the user's branch only while no agent has one below its name.
        git(&repo, &["checkout", "-b", "elsewhere"]).await?;
        git(&repo, &["worktree", "remove", first.to_str().unwrap()]).await?;
        git(&repo, &["branch", "-D", "heldout/taken/w1"]).await?;
        git(&repo, &["branch", "heldout"]).await?;
        let user = git(&repo, &["rev-parse", "heldout"]).await?;

        let second = Place::plan(&repo, &run, "w2", true).await?;
        second.create(&repo, &Default::default()).await?;
        let second = PathBuf::from(second.path);
        assert_eq!(head(&second).await?, "heldout-agents/taken/w2");
        // No later agent gets a name that is in use, and an attempt that failed takes only its own away.
        assert!(has_agent_branch(&repo, "taken", "w2").await);
        assert!(!has_agent_branch(&repo, "taken", "w3").await);
        let before = heads().await?;
        let failed = Place::plan(&repo, &run, "w3", true).await?;
        failed.create(&repo, &Default::default()).await?;
        let error = failed.rollback(&repo, anyhow::anyhow!("no client")).await;
        assert_eq!(error.to_string(), "no client");
        assert_eq!(heads().await?, before);

        // The user can remove the branch while the run goes on. Both names are found from then on.
        git(&repo, &["branch", "-D", "heldout"]).await?;
        let fourth = Place::plan(&repo, &run, "w4", true).await?;
        fourth.create(&repo, &Default::default()).await?;
        let fourth = PathBuf::from(fourth.path);
        let before = heads().await?;
        for (dir, branch) in [
            (&second, "heldout-agents/taken/w2"),
            (&fourth, "heldout/taken/w4"),
        ] {
            let mut rest = Vec::new();
            clean(dir, &mut rest, &Nobody::default()).await?;
            assert!(!dir.exists(), "{branch}");
            assert_eq!(heads().await?, before, "{branch}");
            restore(dir, &Default::default()).await?;
            assert_eq!(head(dir).await?, branch);
        }
        assert_eq!(git(&repo, &["rev-parse", "elsewhere"]).await?, user);
        Ok(())
    }
}
