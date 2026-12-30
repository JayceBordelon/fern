//! Takes away the worktree of a finished agent. Its branch stays, so the folder can come back.
//!
//! Nothing is deleted under the folder's own name. It is renamed to `.old-<id>` and checked once
//! more where nobody finds it by its path, then to `.tmp-<uuid>`, which is garbage. Whatever stops
//! this halfway leaves a whole folder that `restore` puts back, or garbage that the next pass deletes.
use super::*;
use std::{
    ffi::OsStr,
    io::{Read, Write},
    os::unix::ffi::OsStrExt,
};

/// Git reads a whole checkout here, which can take a while on a cold disk.
const LONG: Duration = Duration::from_secs(120);
const UNREADABLE: &str = "Git cannot read this worktree. Its repository was moved or deleted, or its .git file is broken.";
const TAKEN: &str = "The agent resumed.";

/// A name in the same run for something that is only waiting to be deleted.
pub(super) fn garbage(path: &Path) -> PathBuf {
    path.with_file_name(format!(".tmp-{}", uuid::Uuid::new_v4()))
}

pub(super) fn is_garbage(path: &Path) -> bool {
    let id = name(path).strip_prefix(".tmp-");
    id.is_some_and(|id| uuid::Uuid::try_parse(id).is_ok())
}

/// Holds the repository of a worktree, for the day the worktree is gone.
fn origin(dir: &Path) -> PathBuf {
    dir.with_extension("repo")
}

/// What `remember` wrote, or none if nothing has this name. Agents and the user can write here too,
/// so everything else is an error and stays.
fn recall(origin: &Path) -> Result<Option<String>> {
    if !present(origin) {
        return Ok(None);
    }
    let mut repo = String::new();
    let read = copy::open_file(origin)
        .and_then(|file| Ok(file.take(libc::PATH_MAX as u64).read_to_string(&mut repo)?));
    // It is empty if Heldout stopped before it wrote the path.
    let path = repo.is_empty() || repo.starts_with('/') && !repo.contains('\n');
    ensure!(
        read.is_ok() && path,
        "{} was not written by Heldout.",
        origin.display()
    );
    Ok(Some(repo))
}

/// The repository of a worktree that is gone.
pub(crate) fn repository(dir: &Path) -> Option<String> {
    if dir.exists() {
        return None;
    }
    recall(&origin(dir)).ok()?
}

pub(super) fn is_origin(path: &Path) -> bool {
    name(path).strip_suffix(".repo").is_some_and(is_worker) && recall(path).is_ok()
}

pub(super) fn old(dir: &Path) -> PathBuf {
    dir.with_file_name(format!(".old-{}", name(dir)))
}

fn name(path: &Path) -> &str {
    path.file_name().and_then(OsStr::to_str).unwrap_or_default()
}

/// The branch of the agent whose folder is `dir`. Git finds it from `cwd`.
async fn branch(dir: &Path, cwd: &str) -> String {
    let [usual, other] = branches(dir.parent().map(name).unwrap_or_default(), name(dir));
    match has_branch(cwd, &other).await {
        true => other,
        false => usual,
    }
}

pub(super) async fn remember(dir: &Path) -> Result<()> {
    let cwd = dir.to_str().context("Workspace must be UTF-8")?;
    let find = ["rev-parse", "--path-format=absolute", "--git-common-dir"];
    let (origin, repo) = (origin(dir), git(cwd, &find).await?);
    match recall(&origin)? {
        Some(known) if known == repo => return Ok(()),
        Some(_) => fs::remove_file(&origin)?,
        None => {}
    }
    Ok(fs::File::create_new(origin)?.write_all(repo.as_bytes())?)
}

pub(super) fn forget(dir: &Path) {
    let origin = origin(dir);
    if is_origin(&origin) {
        let _ = fs::remove_file(origin);
    }
}

/// All that Git prints. A list that was cut short would hide what gets lost.
async fn list(cwd: &str, args: &[&str]) -> Result<Vec<u8>> {
    let mut args = args.to_vec();
    args.splice(0..0, ["--no-optional-locks", "-c", "core.fsmonitor=false"]);
    let output = failures::git_command(cwd, &args).output();
    let output = tokio::time::timeout(LONG, output).await??;
    ensure!(output.status.success(), "git {} failed", args[3]);
    Ok(output.stdout)
}

fn names(paths: &[PathBuf]) -> String {
    let more = paths.len().saturating_sub(3);
    let mut names: Vec<_> = paths[..paths.len() - more]
        .iter()
        .map(|path| path.display().to_string())
        .collect();
    if more > 0 {
        names.push(format!("{more} more"));
    }
    names.join(", ")
}

/// Proves that a branch or a build brings back all that is in the worktree `dir`, and returns its
/// repository. An error is a sentence for the user. `builds` receives what a build makes again.
async fn check(dir: &Path, branch: &str, builds: &mut Vec<PathBuf>) -> Result<String> {
    let path = dir.to_owned();
    if let Some(program) =
        tokio::task::spawn_blocking(move || crate::process::working_in(&path)).await?
    {
        bail!("A process still has its working directory here: {program}.");
    }
    let cwd = dir.to_str().context(UNREADABLE)?;
    let find = [
        "rev-parse",
        "--path-format=absolute",
        "--show-toplevel",
        "--git-dir",
        "--git-common-dir",
    ];
    let found = git(cwd, &find).await.context(UNREADABLE)?;
    let [top, own, common] = found.lines().collect::<Vec<_>>()[..] else {
        bail!(UNREADABLE);
    };
    // Without a usable .git here, Git answers for a repository further up.
    ensure!(Path::new(top) == dir, UNREADABLE);
    ensure!(
        own != common && !Path::new(common).starts_with(dir),
        "It is a separate repository, not a worktree of the project."
    );
    let status = [
        "status",
        "--porcelain",
        "-z",
        "--untracked-files=normal",
        "--ignored=matching",
        "--ignore-submodules=none",
    ];
    let (mut changed, mut ignored) = (false, Vec::new());
    let rows = list(cwd, &status).await.context(UNREADABLE)?;
    for row in rows.split(|&b| b == 0).filter(|row| !row.is_empty()) {
        match row.strip_prefix(b"!! ") {
            Some(file) => {
                let file = Path::new(OsStr::from_bytes(file));
                if build_output(&dir.join(file)) {
                    builds.push(dir.join(file));
                } else {
                    ignored.push(file.to_owned());
                }
            }
            None => changed = true,
        }
    }
    ensure!(!changed, "Uncommitted changes.");
    // Git calls such a worktree clean and deletes these files with it.
    ensure!(
        ignored.is_empty(),
        "Ignored files that are not build output: {}.",
        names(&ignored)
    );
    // `H 100644 <object> <stage>\t<path>`. Git says nothing about changes in a file with another
    // letter, and keeps the commits of a submodule with the worktree.
    let files = list(cwd, &["ls-files", "-v", "-s", "-z"]);
    for row in files.await.context(UNREADABLE)?.split(|&b| b == 0) {
        let Some(tab) = row.iter().position(|&b| b == b'\t') else {
            continue;
        };
        let path = dir.join(OsStr::from_bytes(&row[tab + 1..]));
        if row[2..].starts_with(b"160000") {
            let empty = fs::read_dir(&path).map_or(true, |mut files| files.next().is_none());
            ensure!(empty, "It contains an initialized submodule.");
        } else if row[0] != b'H' && path.symlink_metadata().is_ok() {
            let file = path.strip_prefix(dir)?.display();
            bail!(
                "{file} is marked assume-unchanged or skip-worktree, so git status hides its changes."
            );
        }
    }
    ensure!(
        !Path::new(own).join("modules").exists(),
        "It holds the repository of a submodule."
    );
    ensure!(
        !Path::new(own).join("locked").exists(),
        "Locked with git worktree lock."
    );
    let head = format!("refs/heads/{branch}");
    git(cwd, &["show-ref", "--verify", &head])
        .await
        .with_context(|| format!("Branch {branch} no longer exists."))?;
    let holders = ["for-each-ref", "--contains=HEAD", "--count=1", "refs/heads"];
    ensure!(
        !git(cwd, &holders).await.context(UNREADABLE)?.is_empty(),
        "HEAD is detached at a commit that is on no branch."
    );
    Ok(common.to_owned())
}

/// Knows what the agents do.
pub(crate) trait Crew: Sync {
    /// Proves that nobody needs the folder `dir` of an agent, and nobody can start to while the
    /// guard lives. An error is a sentence for the user.
    fn free(
        &self,
        run: &str,
        id: &str,
        dir: &Path,
    ) -> impl Future<Output = Result<tokio::sync::MutexGuard<'_, ()>>> + Send;
}

/// Removes the folder of a finished agent, or says in a sentence for the user why it stays. Then it
/// loses only what a build makes again. What is left to delete goes to `rest`.
pub(crate) async fn clean(dir: &Path, rest: &mut Vec<PathBuf>, crew: &impl Crew) -> Result<()> {
    let run = dir.parent().map(name).unwrap_or_default();
    let free = || crew.free(run, name(dir), dir);
    ensure!(
        present(&dir.join(".git")) && !present(&dir.with_extension("copy")),
        "Not a git worktree, so its files exist only here."
    );
    let cwd = dir.to_str().context(UNREADABLE)?;
    let (branch, old) = (branch(dir, cwd).await, old(dir));
    let mut builds = Vec::new();
    if let Err(why) = check(dir, &branch, &mut builds).await {
        let _free = free().await?;
        for build in builds {
            let garbage = garbage(dir);
            // The agent could have changed it since.
            if build_output(&build) && fs::rename(&build, &garbage).is_ok() {
                rest.push(garbage);
            }
        }
        return Err(why);
    }
    remember(dir).await?;
    {
        let _free = free().await?;
        fs::rename(dir, &old).context("The worktree could not be renamed.")?;
    }
    let checked = check(&old, &branch, &mut Vec::new()).await;
    let free = free().await;
    let (common, _free) = match (checked, free) {
        (Ok(common), Ok(free)) => (common, free),
        (checked, free) => {
            let _ = fs::rename(&old, dir);
            checked?;
            drop(free?);
            bail!(TAKEN);
        }
    };
    let garbage = garbage(dir);
    // Only a message to the agent takes the folder back in between.
    fs::rename(&old, &garbage).context(TAKEN)?;
    rest.push(garbage);
    // Drops the entry of a worktree that is not there. If that fails, `restore` does it.
    let dir = dir.to_str().context(UNREADABLE)?;
    let _ = git(&common, &["worktree", "remove", dir]).await;
    Ok(())
}

/// Takes a half-made worktree away. Git keeps it locked until its checkout is over, and deleting its
/// files can take minutes.
pub(super) async fn abandon(repo: &str, dir: &Path) -> Result<()> {
    let garbage = garbage(dir);
    if fs::rename(dir, &garbage).is_ok() {
        drop(delete(vec![garbage]));
    }
    let path = dir.to_str().context("Invalid path.")?;
    let remove = ["worktree", "remove", "--force", "--force", path];
    git(repo, &remove).await.map(drop)
}

/// The folder of an agent that holds `cwd`.
pub(crate) fn worktree(cwd: &Path) -> Result<&Path> {
    cwd.ancestors()
        .find(|dir| is_worker(name(dir)) && dir.parent().is_some_and(managed))
        .context("Not a worktree that Heldout created.")
}

/// Brings back the folder that held `cwd`, at the same path and from its branch. The caller keeps
/// `clean` from taking it, but one that `clean` had set aside before can come back by itself meanwhile.
pub(crate) async fn restore(cwd: &Path, stop: &CancellationToken) -> Result<()> {
    let dir = worktree(cwd)?;
    let _ = fs::rename(old(dir), dir);
    if present(&dir.join(".git")) {
        return Ok(());
    }
    let repo = recall(&origin(dir))?.context("Its repository is unknown.")?;
    match fs::remove_dir(dir) {
        Err(e) if e.kind() != ErrorKind::NotFound => return Err(e.into()),
        _ => {}
    }
    let path = dir.to_str().context("Invalid path.")?;
    let branch = branch(dir, &repo).await;
    // One that was deleted by hand still has its entry.
    let _ = git(&repo, &["worktree", "remove", path]).await;
    let head = format!("refs/heads/{branch}");
    git(&repo, &["show-ref", "--verify", &head]).await?;
    let added = failures::checkout(&repo, path, &branch, stop).await;
    if added.is_err() {
        // Nothing was there before, so this is an unfinished checkout.
        let _ = abandon(&repo, dir).await;
    }
    added
}

pub(crate) struct Folder {
    pub run: String,
    pub id: String,
    pub dir: PathBuf,
}

/// The folders of all agents in `root`, and garbage that an interrupted pass left. A folder that
/// was set aside when Heldout stopped gets its name back.
pub(crate) fn folders(root: &Path) -> Result<(Vec<Folder>, Vec<PathBuf>)> {
    let (mut folders, mut rest) = (Vec::new(), Vec::new());
    for run in fs::read_dir(root.join("runs"))? {
        let run = run?.path();
        if !managed(&run) {
            continue;
        }
        put_back(&run)?;
        for entry in fs::read_dir(&run)? {
            let path = entry?.path();
            if !is_dir(&path) {
                continue;
            }
            if is_worker(name(&path)) {
                folders.push(Folder {
                    run: name(&run).into(),
                    id: name(&path).into(),
                    dir: path,
                });
            } else if is_garbage(&path) {
                rest.push(path);
            }
        }
    }
    folders.sort_by(|a, b| (&a.run, a.id.len(), &a.id).cmp(&(&b.run, b.id.len(), &b.id)));
    Ok((folders, rest))
}

pub(super) fn put_back(run: &Path) -> Result<()> {
    for entry in fs::read_dir(run)? {
        let path = entry?.path();
        if let Some(id) = name(&path).strip_prefix(".old-").filter(|id| is_worker(id))
            && is_dir(&path)
        {
            // Fails if there is a newer folder with files, and then both stay.
            let _ = fs::rename(&path, path.with_file_name(id));
        }
    }
    Ok(())
}

/// Deletes on a thread of its own, which can take minutes and must not delay the end of the
/// daemon. The next pass finds what is left.
pub(crate) fn delete(paths: Vec<PathBuf>) -> tokio::sync::oneshot::Receiver<()> {
    let (done, end) = tokio::sync::oneshot::channel();
    std::thread::spawn(move || {
        for path in paths {
            if let Err(e) = fs::remove_dir_all(&path)
                && e.kind() != ErrorKind::NotFound
            {
                eprintln!("heldout: could not delete {}: {e}", path.display());
            }
        }
        let _ = done.send(());
    });
    end
}
