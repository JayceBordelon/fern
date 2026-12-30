//! What the workspace looked like before the first message, so that "Files changed" leaves the user's
//! own edits out.
use crate::failures::{capture_head_sha, git, git_command, git_output};
use std::{
    collections::BTreeMap,
    path::Path,
    time::{Duration, UNIX_EPOCH},
};
use tokio::time;

/// The first message waits for this. A slower repository is compared with HEAD.
const LIMIT: Duration = Duration::from_secs(1);
/// The app lists no more files than this either.
const FILES: usize = 4000;
const NAMES: usize = 1024 * 1024;

/// When each file was last changed, in milliseconds since 1970. None if that is unknown.
pub(crate) type Untracked = BTreeMap<String, Option<i64>>;

/// A commit with the user's edits to tracked files, and the files Git does not track. Of those the
/// commit has nothing, since their content can be private or large.
pub(super) async fn base(workspace: &Path, run: &str) -> (Option<String>, Untracked) {
    let Some(cwd) = workspace.to_str().map(str::to_owned) else {
        return Default::default();
    };
    let Ok(head) = git(&cwd, &["rev-parse", "--verify", "HEAD^{commit}"]).await else {
        return Default::default();
    };
    // A killed Git leaves its temporary index in the repository, so a late one runs to its end unused.
    let (dir, run) = (cwd.clone(), run.to_owned());
    let edits = tokio::spawn(async move { capture_head_sha(&dir, &run).await });
    let files = tokio::spawn(async move { untracked(&cwd).await });
    let (edits, files) = tokio::join!(time::timeout(LIMIT, edits), time::timeout(LIMIT, files));
    let edits = edits.ok().and_then(Result::ok).and_then(Result::ok);
    let files = files.ok().and_then(Result::ok).unwrap_or_default();
    (Some(edits.unwrap_or(head)), files)
}

/// Lets Git remove the commit, once nothing compares with it any more.
pub(super) async fn forget(workspace: &Path, run: &str) {
    if let Some(cwd) = workspace.to_str() {
        // Without edits there never was one.
        let _ = git(cwd, &["update-ref", "-d", &format!("refs/heldout/{run}")]).await;
    }
}

async fn untracked(cwd: &str) -> Untracked {
    let args = ["ls-files", "--others", "--exclude-standard", "-z"];
    let names = git_output(git_command(cwd, &args), NAMES).await;
    let names = names.unwrap_or_default();
    // Each name ends with a zero byte, so what comes after the last one was cut off.
    let whole = names.iter().rposition(|&b| b == 0).unwrap_or(0);
    let mut files = Untracked::new();
    for name in names[..whole].split(|&b| b == 0).take(FILES) {
        let Ok(name) = std::str::from_utf8(name) else {
            continue;
        };
        if !name.is_empty() {
            files.insert(name.into(), changed(&Path::new(cwd).join(name)).await);
        }
    }
    files
}

async fn changed(path: &Path) -> Option<i64> {
    let entry = tokio::fs::symlink_metadata(path).await.ok()?;
    let since = entry.modified().ok()?.duration_since(UNIX_EPOCH);
    i64::try_from(since.ok()?.as_millis()).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, process::Command, time::Instant};

    fn run(dir: &Path, args: &[&str]) -> String {
        let who = [
            "-c",
            "user.name=Heldout",
            "-c",
            "user.email=heldout@example.org",
        ];
        let run = Command::new("git")
            .args(who)
            .args(args)
            .current_dir(dir)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .output()
            .unwrap();
        assert!(run.status.success(), "{args:?}: {run:?}");
        String::from_utf8(run.stdout).unwrap()
    }

    fn names(untracked: &Untracked) -> Vec<&str> {
        untracked.keys().map(String::as_str).collect()
    }

    /// Everything of the repository that belongs to the user.
    fn state(dir: &Path) -> impl PartialEq + std::fmt::Debug {
        let index = fs::read(dir.join(".git/index")).ok();
        let status = run(dir, &["status", "--porcelain"]);
        (index, status, run(dir, &["stash", "list"]))
    }

    #[tokio::test]
    async fn the_users_edits_before_the_first_message_are_part_of_the_base() {
        let write = |dir: &Path, name: &str| fs::write(dir.join(name), "changed").unwrap();
        type Edit<'a> = &'a dyn Fn(&Path);
        let cases: [(&str, Edit, &[&str]); 7] = [
            ("clean", &|_| {}, &[]),
            ("modified", &|dir| write(dir, "a"), &[]),
            (
                "deleted",
                &|dir| fs::remove_file(dir.join("a")).unwrap(),
                &[],
            ),
            (
                "staged",
                &|dir| {
                    write(dir, "new");
                    run(dir, &["add", "new"]);
                },
                &[],
            ),
            (
                "untracked",
                &|dir| {
                    fs::write(dir.join(".gitignore"), "ignored").unwrap();
                    fs::create_dir(dir.join("notes")).unwrap();
                    for name in ["ignored", "notes/ä b", "\"q"] {
                        write(dir, name);
                    }
                },
                &["\"q", ".gitignore", "notes/ä b"],
            ),
            (
                "a repository inside",
                &|dir| {
                    fs::create_dir(dir.join("inner")).unwrap();
                    run(&dir.join("inner"), &["init", "-q"]);
                    run(&dir.join("inner"), &["commit", "-qm1", "--allow-empty"]);
                },
                &["inner/"],
            ),
            (
                "a filter that takes longer than the message may wait",
                &|dir| {
                    run(dir, &["config", "filter.slow.clean", "sleep 3; cat"]);
                    fs::write(dir.join(".git/info/attributes"), "a filter=slow").unwrap();
                    write(dir, "a");
                },
                &[],
            ),
        ];
        for (name, edit, untracked) in cases {
            let dir = tempfile::tempdir().unwrap();
            let dir = dir.path();
            run(dir, &["init", "-q"]);
            write(dir, "a");
            fs::write(dir.join("a"), "first").unwrap();
            run(dir, &["add", "."]);
            run(dir, &["commit", "-qmfirst"]);
            let head = run(dir, &["rev-parse", "HEAD"]);
            edit(dir);
            let slow = name.starts_with("a filter");
            let before = (!slow).then(|| state(dir));
            let start = Instant::now();
            let (base, files) = base(dir, "r1").await;
            // The slow filter alone takes three seconds.
            assert!(start.elapsed() < Duration::from_millis(2800), "{name}");
            assert_eq!(names(&files), untracked, "{name}");
            for (file, changed) in &files {
                assert!(changed.unwrap() > 1_600_000_000_000, "{name}: {file}");
            }
            let base = base.unwrap();
            if slow {
                assert_eq!(base, head.trim(), "{name}");
                continue;
            }
            assert_eq!(run(dir, &["diff", "--name-only", &base]), "", "{name}");
            assert_eq!(Some(state(dir)), before, "{name}");
            // Git removes a commit that no name reaches after two weeks.
            if base != head.trim() {
                let kept = run(dir, &["rev-parse", "refs/heldout/r1"]);
                assert_eq!(kept.trim(), base, "{name}");
            }
        }
    }

    #[tokio::test]
    async fn without_a_first_commit_there_is_no_base() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("a"), "").unwrap();
        assert_eq!(base(dir.path(), "r1").await, Default::default());
        run(dir.path(), &["init", "-q"]);
        run(dir.path(), &["add", "a"]);
        assert_eq!(base(dir.path(), "r1").await, Default::default());
    }
}
