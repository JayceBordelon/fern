use super::*;
use std::{fs, os::unix::fs::symlink, process::Command};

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
            "fern/run/w2",
            root.to_str().unwrap(),
            &base,
        ],
    );
    let tree = Checkout::new(root.clone(), &base).unwrap();
    fs::write(root.join("src/main.rs"), "fn start() {}\n").unwrap();
    git(&root, &["commit", "-am", "worker"]);
    git(repo.path(), &["merge", "--ff-only", "fern/run/w2"]);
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

#[tokio::test]
async fn a_failed_first_snapshot_is_retried_on_refresh() {
    let repo = repo();
    let root = repo.path().canonicalize().unwrap();
    let code = Code::default();
    fs::rename(root.join(".git"), root.join("offline")).unwrap();
    code.start("r", &root).await;
    assert!(code.trees("r", Some("lead")).await.unwrap()["lead"].is_err());
    fs::rename(root.join("offline"), root.join(".git")).unwrap();
    let trees = code.trees("r", Some("lead")).await.unwrap();
    let tree = trees["lead"].as_ref().unwrap();
    fs::write(root.join("old"), "after retry").unwrap();
    let refreshed = code.trees("r", Some("lead")).await.unwrap();
    assert!(Arc::ptr_eq(tree, refreshed["lead"].as_ref().unwrap()));
    assert_eq!(tree.changes(".").await.unwrap().files["old"], 'M');
}

#[tokio::test]
async fn lead_preserves_initial_edits_and_untracked_files_across_turns() {
    let repo = repo();
    let root = repo.path().canonicalize().unwrap();
    fs::write(root.join("old"), "my edit\n").unwrap();
    fs::write(root.join("notes"), "my notes\n").unwrap();
    let code = Code::default();
    code.start("r", &root).await;
    let lead = || async {
        code.trees("r", Some("lead"))
            .await
            .unwrap()
            .remove("lead")
            .unwrap()
            .unwrap()
    };
    assert!(lead().await.changes(".").await.unwrap().files.is_empty());
    fs::write(root.join("old"), "worker edit\n").unwrap();
    fs::remove_file(root.join("notes")).unwrap();
    fs::write(root.join("src/main.rs"), "new\n").unwrap();
    git(&root, &["commit", "-am", "lead"]);
    code.start("r", &root).await;
    let tree = lead().await;
    assert_eq!(
        json!(tree.changes(".").await.unwrap().files),
        json!({"old":"M","notes":"D","src/main.rs":"M"})
    );
    let patch = tree.preview("old", Side::Diff).await.unwrap();
    assert!(patch.contains("-my edit\n+worker edit"));
    assert_eq!(
        tree.preview("notes", Side::Base).await.unwrap(),
        "my notes\n"
    );
    assert!(
        tree.preview("notes", Side::Diff)
            .await
            .unwrap()
            .contains("-my notes")
    );
    assert!(code.trees("other", None).await.is_err());
}

#[tokio::test]
async fn untracked_folders_collapse_and_a_large_list_still_shows_changes() {
    let repo = repo();
    let root = repo.path().canonicalize().unwrap();
    let tree = Checkout::start(&root).await.unwrap();
    fs::create_dir(root.join("empty")).unwrap();
    fs::create_dir(root.join("generated")).unwrap();
    fs::write(root.join("generated/file"), "generated").unwrap();
    assert_eq!(
        json!(tree.changes(".").await.unwrap().files),
        json!({"generated/":"?"})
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
    let tree = Checkout::start(&src).await.unwrap();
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
    let tree = Checkout::start(&root).await.unwrap();
    for (name, content, reason) in [
        ("binary", vec![0, 1], "Binary"),
        ("nonutf8", vec![255], "Binary"),
        ("huge", vec![b'x'; 524289], "Too large"),
        ("tall", vec![b'\n'; 8001], "Too large"),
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
    let later = Checkout::start(&root).await.unwrap();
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
