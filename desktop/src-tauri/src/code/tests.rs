use super::*;
use std::{fs, os::unix::fs::symlink, path::Path, process::Command, time::SystemTime};

fn git(root: &Path, args: &[&str]) -> String {
    let result = Command::new("git")
        .current_dir(root)
        .args([
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.invalid",
            "-c",
            "commit.gpgSign=false",
            "-c",
            "core.hooksPath=/dev/null",
        ])
        .args(args)
        .output()
        .unwrap();
    assert!(
        result.status.success(),
        "{args:?} {}",
        String::from_utf8_lossy(&result.stderr)
    );
    String::from_utf8(result.stdout).unwrap().trim().to_owned()
}

fn repo() -> tempfile::TempDir {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    git(root, &["init", "-b", "main"]);
    fs::create_dir(root.join("src")).unwrap();
    fs::write(root.join("src/main.rs"), "fn main() {}\n").unwrap();
    fs::write(root.join("old"), "gone\n").unwrap();
    fs::write(root.join(".gitignore"), "ignored\n").unwrap();
    git(root, &["add", "."]);
    git(root, &["commit", "-m", "initial"]);
    tmp
}

#[tokio::test]
async fn worker_compares_committed_staged_and_untracked_files_to_its_own_base() {
    let repo = repo();
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let base = git(repo.path(), &["rev-parse", "HEAD"]);
    git(
        repo.path(),
        &[
            "worktree",
            "add",
            "-b",
            "heldout/run/w2",
            root.to_str().unwrap(),
            &base,
        ],
    );
    let tree = Checkout::new(&json!({"path":root,"base":base})).unwrap();
    fs::write(root.join("src/main.rs"), "fn start() {}\n").unwrap();
    git(&root, &["commit", "-am", "worker"]);
    git(repo.path(), &["merge", "--ff-only", "heldout/run/w2"]);
    git(&root, &["rm", "old"]);
    fs::write(root.join("ignored"), "secret").unwrap();
    let name = "src/[notes] new.js";
    fs::write(root.join(name), "const x = 1").unwrap();
    fs::write(root.join("src/main.rs"), "fn run() {}\n").unwrap();
    let changes = tree.changes(".").await.unwrap().files;
    assert_eq!(
        json!(changes),
        json!({"src/main.rs":"M","old":"D",name:"?"})
    );
    let patch = tree.preview("src/main.rs", Side::Diff).await.unwrap();
    assert!(patch.contains("-fn main() {}\n+fn run() {}"));
    let patch = tree.preview(name, Side::Diff).await.unwrap();
    assert!(patch.contains("+const x = 1"));
    assert_eq!(tree.preview("old", Side::Base).await.unwrap(), "gone\n");
    assert!(
        tree.preview("old", Side::Diff)
            .await
            .unwrap()
            .contains("-gone")
    );
    assert!(tree.preview("old", Side::File).await.is_err());
    assert!(tree.preview("ignored", Side::File).await.is_err());
    assert!(tree.preview(".gitignore", Side::File).await.is_err());
}

fn at_head(root: &Path) -> Checkout {
    let base = git(root, &["rev-parse", "HEAD"]);
    Checkout::new(&json!({"path":root,"base":base})).unwrap()
}

#[tokio::test]
async fn edits_from_before_the_first_message_are_not_changes() {
    let repo = repo();
    let root = repo.path().canonicalize().unwrap();
    fs::write(root.join("old"), "my edit\n").unwrap();
    let base = git(&root, &["stash", "create"]);
    // A folder that is a repository of its own is one entry.
    git(&root, &["init", "nested"]);
    let names = ["notes", "added", "draft", "gone", "nested/"];
    for name in &names[..4] {
        fs::write(root.join(name), "mine\n").unwrap();
    }
    let untracked = names.map(|name| (name.to_owned(), git::modified(&root.join(name))));
    let untracked = BTreeMap::from(untracked);
    let tree = Checkout::new(&json!({"path":root,"base":base,"untracked":untracked})).unwrap();
    assert!(tree.changes(".").await.unwrap().files.is_empty());

    fs::write(root.join("old"), "agent edit\n").unwrap();
    fs::write(root.join("src/main.rs"), "new\n").unwrap();
    fs::write(root.join("draft"), "agent draft\n").unwrap();
    let later = SystemTime::now() + Duration::from_secs(5);
    let draft = fs::File::options().append(true).open(root.join("draft"));
    draft.unwrap().set_modified(later).unwrap();
    fs::remove_file(root.join("gone")).unwrap();
    git(&root, &["add", "added"]);
    git(&root, &["commit", "-am", "lead"]);
    assert_eq!(
        json!(tree.changes(".").await.unwrap().files),
        json!({"old":"M","src/main.rs":"M","draft":"?"})
    );
    let patch = tree.preview("old", Side::Diff).await.unwrap();
    assert!(patch.contains("-my edit\n+agent edit"), "{patch}");
}

#[tokio::test]
async fn a_removed_worktree_shows_the_changes_on_its_branch() {
    let repo = repo();
    let root = repo.path().canonicalize().unwrap();
    let base = git(&root, &["rev-parse", "HEAD"]);
    git(&root, &["switch", "-c", "heldout/r/w1"]);
    fs::write(root.join("src/main.rs"), "fn start() {}\n").unwrap();
    fs::write(root.join("new"), "fresh\n").unwrap();
    fs::write(root.join(".env"), "TOKEN=1\n").unwrap();
    fs::remove_file(root.join("old")).unwrap();
    git(&root, &["add", "-A"]);
    git(&root, &["commit", "-m", "worker"]);
    git(&root, &["switch", "main"]);
    let gone = root.join("w1");
    let place = json!({"path":gone,"base":base,"branch":"heldout/r/w1","repo":root.join(".git")});
    let tree = Arc::new(Checkout::new(&place).unwrap());
    let row = || async { group(list(("w1".into(), Ok(tree.clone()))).await, &mut 100) };
    assert_eq!(
        row().await,
        json!({"author":"w1","removed":true,
            "files":{".env":"A","new":"A","old":"D","src/main.rs":"M"}})
    );
    for (name, side, shown) in [
        ("src/main.rs", Side::Diff, "-fn main() {}\n+fn start() {}"),
        ("src/main.rs", Side::File, "fn start() {}"),
        ("new", Side::Diff, "+fresh"),
        ("old", Side::Diff, "-gone"),
        ("old", Side::Base, "gone"),
    ] {
        let text = tree.preview(name, side).await.unwrap();
        assert!(text.contains(shown), "{name} {text}");
    }
    assert_eq!(tree.preview(".env", Side::Diff).await, Err("Private file."));

    git(&root, &["branch", "-D", "heldout/r/w1"]);
    let lost = json!({"author":"w1","removed":true,"notice":"Worktree and branch removed."});
    assert_eq!(row().await, lost);
}

#[tokio::test]
async fn only_the_open_session_reaches_git() {
    let code = Code::default();
    code.show("r").await;
    assert_eq!(code.trees("other", None).await.err(), Some(CLOSED));
}

#[tokio::test]
async fn untracked_files_in_new_folders_are_selectable_and_large_lists_stay_bounded() {
    let repo = repo();
    let root = repo.path().canonicalize().unwrap();
    let tree = at_head(&root);
    fs::create_dir(root.join("empty")).unwrap();
    fs::create_dir(root.join("generated")).unwrap();
    fs::write(root.join("generated/file"), "generated").unwrap();
    assert_eq!(
        json!(tree.changes(".").await.unwrap().files),
        json!({"generated/file":"?"})
    );
    for i in 0..4002 {
        fs::write(root.join(format!("{i:04}{}", "x".repeat(134))), "").unwrap();
    }
    let mut left = MAX_FILES;
    let row = group(list(("lead".into(), Ok(Arc::new(tree)))).await, &mut left);
    assert_eq!(row["files"].as_object().unwrap().len(), 4000);
    assert_eq!(row["notice"], "and 3 more");
}

#[tokio::test]
async fn paths_are_scoped_even_from_a_subdirectory_and_treat_pathspecs_literally() {
    let repo = repo();
    let root = repo.path().canonicalize().unwrap();
    let src = root.join("src");
    let tree = at_head(&src);
    fs::write(root.join("other"), "outside").unwrap();
    fs::write(src.join("main.rs"), "new\n").unwrap();
    fs::write(src.join(":(glob)*"), "literal").unwrap();
    symlink(&root, src.join("parent")).unwrap();
    symlink(root.join("other"), src.join("link")).unwrap();
    assert_eq!(
        tree.preview(":(glob)*", Side::File).await.unwrap(),
        "literal"
    );
    assert_eq!(
        tree.preview(src.join("main.rs").to_str().unwrap(), Side::Base)
            .await
            .unwrap(),
        "fn main() {}\n"
    );
    assert!(
        tree.preview("main.rs", Side::Diff)
            .await
            .unwrap()
            .contains("+new")
    );
    assert!(!tree.changes(".").await.unwrap().files.contains_key("other"));
    for path in [
        "link",
        "parent/other",
        "../other",
        "/other",
        ".git/config",
        "*",
        "main.rs\0",
    ] {
        assert!(tree.preview(path, Side::File).await.is_err(), "{path}");
        assert!(tree.preview(path, Side::Diff).await.is_err(), "{path}");
    }
}

#[tokio::test]
async fn preview_limits_cover_binary_long_and_oversized_files_on_both_sides() {
    let repo = repo();
    let root = repo.path().canonicalize().unwrap();
    let tree = at_head(&root);
    for (name, content, reason) in [
        ("binary", vec![0, 1], "Binary"),
        ("nonutf8", vec![255], "Binary"),
        ("huge", vec![b'x'; git::LIMIT + 1], "Too large"),
    ] {
        fs::write(root.join(name), content).unwrap();
        for side in [Side::File, Side::Diff] {
            assert!(
                tree.preview(name, side)
                    .await
                    .unwrap_err()
                    .starts_with(reason)
            );
        }
    }
    git(&root, &["add", "."]);
    git(&root, &["commit", "-m", "larger"]);
    let later = at_head(&root);
    fs::remove_file(root.join("huge")).unwrap();
    assert!(
        later
            .preview("huge", Side::Diff)
            .await
            .unwrap_err()
            .starts_with("Too large")
    );
    assert!(
        later
            .preview("huge", Side::Base)
            .await
            .unwrap_err()
            .starts_with("Too large")
    );
}
