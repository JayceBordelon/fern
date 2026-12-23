//! Run directories belong to Fern. The lead's checkout and repos/ never do.
use crate::{config_dir, failures::git};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    env, fs,
    io::ErrorKind,
    path::{Path, PathBuf},
    time::{Duration, SystemTime},
};
use tokio::process::Command;

mod copy;

const MARKER: &str = ".fern-run";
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
    let mut options = config()?;
    options.insert("workspace".into(), json!(root));
    let dir = config_dir();
    fs::create_dir_all(&dir)?;
    let file = tempfile::NamedTempFile::new_in(&dir)?;
    serde_json::to_writer_pretty(&file, &options)?;
    file.persist(dir.join("config.json"))?;
    Ok(root)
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
    if let Some(path) = env::var_os("FERN_WORKSPACE") {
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
    initialize(&home.join("Fern/workspace"))
}

pub(crate) fn valid_run(run: &str) -> bool {
    (1..=190).contains(&run.len())
        && run
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

pub(crate) fn run_dir(run: &str) -> Result<PathBuf> {
    ensure!(valid_run(run), "Invalid workspace run id.");
    let path = root()?.join("runs").join(run);
    if directory(&path)? {
        fs::write(path.join(MARKER), run)?;
    } else {
        ensure!(managed(&path), "Run directory is not managed by Fern.");
    }
    prepare_caches(&path)?;
    Ok(path)
}

pub(crate) fn prepare_caches(path: &Path) -> Result<()> {
    ensure!(managed(path), "Run directory is not managed by Fern.");
    directory(&path.join("tmp"))?;
    Ok(())
}

fn managed(path: &Path) -> bool {
    path.symlink_metadata().is_ok_and(|m| m.is_dir())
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
            return Ok(Self {
                path: path.into(),
                branch: Some(format!("fern/{run}/{id}")),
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
                &[("FERN_LEAD", lead), ("FERN_PATH", path)],
            )
        } else {
            crate::prompts::fill(
                include_str!("../../prompts/workspace-shared.txt"),
                &[("FERN_LEAD", lead)],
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

    pub async fn create(&self, lead: &str) -> Result<()> {
        match &self.setup {
            Setup::Shared => Ok(()),
            Setup::Copy(project) => project.install(Path::new(&self.path)),
            Setup::Worktree => {
                let branch = self.branch.as_deref().unwrap();
                let base = self.base.as_deref().unwrap();
                // Claim the branch first so a failed checkout can never delete a preexisting one.
                git(lead, &["branch", branch, base]).await?;
                if let Err(e) = git(lead, &["worktree", "add", &self.path, branch]).await {
                    return Err(self.rollback(lead, e).await);
                }
                Ok(())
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
                    git(lead, &["worktree", "remove", "--force", &self.path]).await?;
                }
                let name = format!("refs/heads/{branch}");
                let base = self.base.as_deref().unwrap();
                git(lead, &["update-ref", "-d", &name, base]).await?;
            }
        }
        Ok(())
    }
}

fn is_worker(name: &str) -> bool {
    name.strip_prefix('w')
        .is_some_and(|n| n.parse::<u64>().is_ok())
}

/// Scratch work in `tmp` stays as long as an agent of the run still has its directory.
fn has_worker(path: &Path) -> Result<bool> {
    for entry in fs::read_dir(path)? {
        let entry = entry?;
        if is_worker(&entry.file_name().to_string_lossy()) && entry.file_type()?.is_dir() {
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
        if tmp.symlink_metadata().is_ok_and(|m| m.is_dir()) {
            let old = path.join(format!(".tmp-{}", uuid::Uuid::new_v4()));
            fs::rename(tmp, &old)?;
            tokio::task::spawn_blocking(move || fs::remove_dir_all(old));
        }
    }
    Ok(())
}

/// The first line of the file that build tools put in a folder they can make again.
const CACHE_TAG: &str = "Signature: 8a477f597d28d172789f06886806bc55";

/// Whether a build makes this ignored path again.
fn build_output(path: &Path) -> bool {
    path.file_name().is_some_and(|name| name == "node_modules")
        || fs::read(path.join("CACHEDIR.TAG"))
            .is_ok_and(|tag| tag.starts_with(CACHE_TAG.as_bytes()))
}

async fn remove_tree(path: &Path, branch: &str) -> Result<()> {
    let cwd = path.to_str().context("Invalid worker path.")?;
    ensure!(
        git(cwd, &["symbolic-ref", "--short", "HEAD"]).await? == branch,
        "branch changed"
    );
    let status = git(
        cwd,
        &[
            "status",
            "--porcelain",
            "-z",
            "--untracked-files=normal",
            "--ignored=matching",
        ],
    )
    .await?;
    let mut ignored = Vec::new();
    for row in status.split_terminator('\0') {
        let file = row.strip_prefix("!! ").context("uncommitted changes")?;
        if !build_output(&path.join(file)) {
            ignored.push(file);
        }
    }
    // Git calls such a worktree clean and deletes these files with it.
    ensure!(ignored.is_empty(), "ignored files: {}", ignored.join(", "));
    let refs = git(
        cwd,
        &[
            "for-each-ref",
            "--contains=HEAD",
            "--format=%(refname)",
            "refs/heads",
            "refs/remotes",
        ],
    )
    .await?;
    ensure!(
        refs.lines().any(|r| r != format!("refs/heads/{branch}")),
        "unmerged commits"
    );
    let common = git(
        cwd,
        &["rev-parse", "--path-format=absolute", "--git-common-dir"],
    )
    .await?;
    git(&common, &["worktree", "remove", cwd]).await?;
    // Git refuses deletion if the primary branch does not contain this tip.
    let _ = git(&common, &["branch", "-d", branch]).await;
    Ok(())
}

/// Only expire directories with our marker. If a worktree cannot be verified,
/// leave it registered and report it instead of recursively deleting the run.
pub(crate) async fn prune(
    root: &Path,
    now: SystemTime,
    active: impl Fn(&str) -> bool,
) -> Result<Vec<String>> {
    let mut kept = vec![];
    let mut runs = tokio::fs::read_dir(root.join("runs")).await?;
    while let Some(entry) = runs.next_entry().await? {
        let path = entry.path();
        if !managed(&path) {
            continue;
        }
        let run = entry.file_name().into_string().unwrap();
        let age = now
            .duration_since(path.join(MARKER).metadata()?.modified()?)
            .unwrap_or_default();
        if age < RETENTION || active(&run) {
            continue;
        }
        let mut children = tokio::fs::read_dir(&path).await?;
        let mut retain = false;
        while let Some(child) = children.next_entry().await? {
            let name = child.file_name().to_string_lossy().into_owned();
            if name == MARKER {
                continue;
            }
            if let Some(id) = name.strip_suffix(".copy").filter(|id| is_worker(id)) {
                if !path.join(id).is_dir() && child.path().try_exists()? {
                    retain = true;
                }
                continue;
            }
            let worker = is_worker(&name);
            if !child.file_type().await?.is_dir()
                || !(worker || name == "tmp" || name.starts_with(".tmp-"))
            {
                retain = true;
                continue;
            }
            if worker {
                let branch = format!("fern/{run}/{name}");
                let dir = child.path();
                let (label, removed) = if !dir.with_extension("copy").exists()
                    && dir.join(".git").symlink_metadata().is_ok()
                {
                    let removed = remove_tree(&dir, &branch).await;
                    (branch, removed)
                } else {
                    let label = dir.display().to_string();
                    let removed =
                        tokio::task::spawn_blocking(move || copy::remove_unchanged(&dir)).await?;
                    (label, removed)
                };
                if let Err(e) = removed {
                    kept.push(format!("{label} ({e})"));
                    retain = true;
                }
            } else {
                tokio::fs::remove_dir_all(child.path()).await?;
            }
        }
        if !retain {
            tokio::fs::remove_file(path.join(MARKER)).await?;
            tokio::fs::remove_dir(path).await?;
        }
    }
    Ok(kept)
}

#[cfg(test)]
mod tests {
    use super::*;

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
        own.create(&shared.path).await?;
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
        prune(&root, future, |_| true).await?;
        prune(&root, SystemTime::now(), |_| false).await?;
        assert!(run.exists());
        prune(&root, future, |_| false).await?;
        assert!(lead.exists() && !run.exists());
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
            place.create(cwd).await?;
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
        let kept = prune(&root, future, |_| false).await?;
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
        first.create(cwd).await?;
        second.create(cwd).await?;
        assert_eq!(first.base, second.base);
        assert_eq!(
            first.base.as_deref(),
            Some(git(cwd, &["rev-parse", "HEAD"]).await?.as_str())
        );
        assert_eq!(first.branch.as_deref(), Some("fern/test/w1"));
        assert_ne!(first.branch, second.branch);
        assert!(!dir.join("w1/private").exists());
        git(&first.path, &commit).await?;
        fs::write(dir.join("w2/local"), "pending")?;
        // Git ignores all of these. Only what a build makes again may go without a word.
        fs::write(lead.join(".git/info/exclude"), "dist\nnode_modules\ntarget")?;
        for (path, text) in [
            ("node_modules/left-pad.js", ""),
            ("target/CACHEDIR.TAG", CACHE_TAG),
            ("target/debug/app", ""),
        ] {
            let file = dir.join("w1").join(path);
            fs::create_dir_all(file.parent().unwrap())?;
            fs::write(file, text)?;
        }
        let future = SystemTime::now() + RETENTION + Duration::from_secs(2);
        let kept = prune(&root, future, |_| false).await?;
        assert_eq!(kept.len(), 2, "{kept:?}");
        assert!(kept.iter().any(|s| s.contains("unmerged commits")));
        assert!(kept.iter().any(|s| s.contains("uncommitted changes")));
        fs::remove_file(dir.join("w2/local"))?;
        git(cwd, &["merge", "--ff-only", "fern/test/w1"]).await?;
        for path in ["dist/review.html", "target/report.html"] {
            let file = dir.join("w2").join(path);
            let folder = file.parent().unwrap();
            fs::create_dir_all(folder)?;
            fs::write(&file, "the only copy")?;
            let kept = prune(&root, future, |_| false).await?;
            assert_eq!(kept.len(), 1, "{kept:?}");
            let name = path.split('/').next().unwrap();
            assert!(
                kept[0].contains(&format!("ignored files: {name}/")),
                "{kept:?}"
            );
            assert_eq!(fs::read_to_string(&file)?, "the only copy");
            fs::remove_dir_all(folder)?;
        }
        assert!(!dir.join("w1").exists());
        let kept = prune(&root, future, |_| false).await?;
        assert!(kept.is_empty(), "{kept:?}");
        assert!(!dir.exists());
        assert!(lead.join("private").exists());
        assert!(
            !git(cwd, &["worktree", "list"])
                .await?
                .contains("fern/test/")
        );
        Ok(())
    }
}
