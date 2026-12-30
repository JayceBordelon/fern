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
    let tree = open("w2", json!({"path":root,"base":base})).await;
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

async fn open(author: &str, place: Value) -> Checkout {
    Checkout::open(author, &place).await.unwrap()
}

async fn at_head(root: &Path) -> Checkout {
    let base = git(root, &["rev-parse", "HEAD"]);
    open("lead", json!({"path":root,"base":base})).await
}

fn untracked(root: &Path, names: &[&str]) -> Value {
    let files = names
        .iter()
        .map(|name| (*name, git::modified(&root.join(name))));
    json!(files.collect::<BTreeMap<_, _>>())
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
    let untracked = untracked(&root, &names);
    let tree = open(
        "lead",
        json!({"path":root,"base":base,"untracked":untracked}),
    )
    .await;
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
    let tree = open("w1", place.clone()).await;
    let row = || async { projects(vec![list("w1", &place).await.unwrap()]).remove(0) };
    let name = root.file_name().unwrap().to_str().unwrap();
    assert_eq!(
        row().await,
        json!({"project":name,"author":"w1","removed":true,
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
    let lost = json!({"project":name,"author":"w1","removed":true,"notice":"Worktree and branch removed."});
    assert_eq!(row().await, lost);
}

#[tokio::test]
async fn only_the_open_session_reaches_git() {
    let code = Code::default();
    code.show("r").await;
    assert_eq!(code.places("other").await.err(), Some(CLOSED));
}

#[tokio::test]
async fn untracked_files_in_new_folders_are_selectable_and_large_lists_stay_bounded() {
    let repo = repo();
    let root = repo.path().canonicalize().unwrap();
    let tree = at_head(&root).await;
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
    let base = git(&root, &["rev-parse", "HEAD"]);
    let place = json!({"path":root,"base":base});
    let row = projects(vec![list("lead", &place).await.unwrap()]).remove(0);
    assert_eq!(row["files"].as_object().unwrap().len(), 4000);
    assert_eq!(row["notice"], "and 3 more");
}

#[tokio::test]
async fn paths_start_at_the_root_even_from_a_subdirectory_and_treat_pathspecs_literally() {
    let repo = repo();
    let root = repo.path().canonicalize().unwrap();
    let src = root.join("src");
    fs::write(root.join("main.rs"), "another\n").unwrap();
    git(&root, &["add", "."]);
    git(&root, &["commit", "-m", "the same name twice"]);
    let tree = at_head(&src).await;
    fs::write(root.join("main.rs"), "outside\n").unwrap();
    fs::write(src.join("main.rs"), "new\n").unwrap();
    fs::write(src.join(":(glob)*"), "literal").unwrap();
    symlink(&root, src.join("parent")).unwrap();
    symlink(root.join("main.rs"), src.join("link")).unwrap();
    let show = async |path: &str, side| tree.preview(path, side).await.unwrap();
    assert_eq!(show("src/:(glob)*", Side::File).await, "literal");
    assert_eq!(show("src/main.rs", Side::Base).await, "fn main() {}\n");
    assert_eq!(show("main.rs", Side::File).await, "outside\n");
    let patch = show("src/main.rs", Side::Diff).await;
    assert!(patch.contains("+++ b/src/main.rs") && patch.contains("+new"));

    // What the chat names starts where the chat did, and never means the file of that name at the root.
    let absolute = |name: &str| root.join(name).to_str().unwrap().to_owned();
    for (asked, rooted, path) in [
        ("main.rs", false, Some("src/main.rs")),
        ("main.rs", true, Some("main.rs")),
        ("src/main.rs", true, Some("src/main.rs")),
        (&*absolute("src/main.rs"), false, Some("src/main.rs")),
        (&*absolute("main.rs"), false, Some("main.rs")),
        ("../main.rs", false, None),
        ("src/../main.rs", true, None),
        ("../other", true, None),
        ("/other", false, None),
        ("/other", true, None),
        (".git/config", true, None),
        ("", false, None),
    ] {
        assert_eq!(tree.name(asked, rooted).as_deref(), path, "{asked}");
    }
    for path in [
        "src/link",
        "src/parent/main.rs",
        "src/../main.rs",
        "../other",
        "/other",
        ".git/config",
        "*",
        "old",
        "main.rs\0",
    ] {
        assert!(tree.preview(path, Side::File).await.is_err(), "{path}");
        assert!(tree.preview(path, Side::Diff).await.is_err(), "{path}");
    }
}

#[tokio::test]
async fn a_chat_in_a_subfolder_leaves_out_the_earlier_files_of_the_whole_repository() {
    let repo = repo();
    let root = repo.path().canonicalize().unwrap();
    let web = root.join("web");
    fs::create_dir(&web).unwrap();
    for name in ["draft", "web/draft", "web/notes", "edited"] {
        fs::write(root.join(name), "mine\n").unwrap();
    }
    let base = git(&root, &["rev-parse", "HEAD"]);
    let old =
        json!({"path":web,"base":base,"untracked":untracked(&web, &["draft", "notes", "gone"])});
    let mut new = old.clone();
    new["outside"] = untracked(&root, &["draft", "edited"]);
    // In a list of an older Heldout, this name means the file in the folder of the chat.
    let files = async |place: &Value| {
        let tree = open("lead", place.clone()).await;
        json!(tree.changes(".").await.unwrap().files)
    };
    assert_eq!(
        (files(&old).await, files(&new).await),
        (json!({}), json!({}))
    );

    let later = SystemTime::now() + Duration::from_secs(5);
    for name in ["edited", "web/draft"] {
        let file = fs::File::options().append(true).open(root.join(name));
        file.unwrap().set_modified(later).unwrap();
    }
    fs::write(root.join("old"), "agent\n").unwrap();
    fs::write(root.join("fresh"), "agent\n").unwrap();
    fs::write(web.join("fresh"), "agent\n").unwrap();
    // Nobody knows which new files elsewhere are the user's, so an old chat shows none of them.
    assert_eq!(
        files(&old).await,
        json!({"old":"M","web/draft":"?","web/fresh":"?"})
    );
    assert_eq!(
        files(&new).await,
        json!({"edited":"?","fresh":"?","old":"M","web/draft":"?","web/fresh":"?"})
    );
    git(&root, &["add", "."]);
    git(&root, &["commit", "-m", "all"]);
    assert_eq!(
        files(&old).await,
        json!({"old":"M","web/draft":"A","web/fresh":"A"})
    );
}

/// A repository with one commit, and an agent's worktree of it.
fn project(folder: &Path) -> String {
    fs::create_dir_all(folder.join("web")).unwrap();
    git(folder, &["init", "-b", "main"]);
    fs::write(folder.join("web/page"), "one\n").unwrap();
    git(folder, &["add", "."]);
    git(folder, &["commit", "-m", "initial"]);
    git(folder, &["rev-parse", "HEAD"])
}

#[tokio::test]
async fn authors_stand_under_the_repository_that_they_changed() {
    let dir = tempfile::tempdir().unwrap();
    let dir = dir.path().canonicalize().unwrap();
    let (api, other, notes) = (
        dir.join("work/api"),
        dir.join("play/api"),
        dir.join("notes"),
    );
    let runs = dir.join("runs/r");
    fs::create_dir_all(&runs).unwrap();
    fs::create_dir(&notes).unwrap();
    let (base, second) = (project(&api), project(&other));
    let agent = |id: &str, repo: &Path, base: &str, change: bool| {
        let (path, branch) = (runs.join(id), format!("heldout/r/{id}"));
        let place = path.to_str().unwrap();
        git(repo, &["worktree", "add", "-b", &branch, place, base]);
        if change {
            fs::write(path.join("new"), id).unwrap();
            git(&path, &["add", "."]);
            git(&path, &["commit", "-m", id]);
        }
        json!({"path":path,"branch":branch,"base":base,"source":repo.join("web"),"repo":null})
    };
    fs::write(api.join("top"), "lead").unwrap();
    let mut places = vec![
        (
            "lead",
            json!({"path":api.join("web"),"base":base,"outside":{}}),
        ),
        ("w1", agent("w1", &other, &second, true)),
        ("w2", agent("w2", &api, &base, true)),
        ("w3", agent("w3", &api, &base, false)),
        ("w4", agent("w4", &api, &base, true)),
        ("w5", agent("w5", &api, &base, true)),
        (
            "w6",
            json!({"path":runs.join("w6"),"branch":null,"base":null,"source":notes,"repo":null}),
        ),
    ];
    // Only the branch of one is left, and another one lost its link to the repository.
    git(
        &api,
        &["worktree", "remove", runs.join("w4").to_str().unwrap()],
    );
    places[4].1["repo"] = json!(api.join(".git"));
    fs::remove_file(runs.join("w5/.git")).unwrap();
    let rows = async |places: &[(&str, Value)]| {
        let mut listed = Vec::new();
        for (author, place) in places {
            listed.push(list(author, place).await.unwrap());
        }
        json!(projects(listed))
    };
    let unread = "Cannot read this checkout.";
    assert_eq!(
        rows(&places).await,
        json!([
            {"project":"work/api","author":"lead","removed":false,"files":{"top":"?"}},
            {"project":"work/api","author":"w2","removed":false,"files":{"new":"A"}},
            {"project":"work/api","author":"w4","removed":true,"files":{"new":"A"}},
            {"project":"work/api","author":"w5","removed":false,"notice":unread},
            {"project":"play/api","author":"w1","removed":false,"files":{"new":"A"}},
            {"project":"notes","author":"w6","removed":false,"notice":"No Git base for this checkout."},
        ])
    );
    // Alone, the name of the folder is enough.
    assert_eq!(rows(&places[1..2]).await[0]["project"], "api");
    assert_eq!(rows(&places[3..4]).await, json!([]));
}

#[test]
fn a_project_has_as_much_of_its_path_as_it_needs() {
    let all = ["/a/x/api", "/b/x/api", "/b/y/api", "/api", "/b/web"].map(PathBuf::from);
    let labels: Vec<_> = all.iter().map(|folder| label(folder, &all)).collect();
    assert_eq!(labels, ["a/x/api", "b/x/api", "y/api", "/api", "web"]);
}

#[tokio::test]
async fn a_submodule_and_a_bare_repository_have_names_too() {
    let dir = tempfile::tempdir().unwrap();
    let dir = dir.path().canonicalize().unwrap();
    let (app, part) = (dir.join("app"), dir.join("part"));
    project(&app);
    project(&part);
    let from = part.to_str().unwrap();
    git(&dir, &["clone", "--bare", from, "store.git"]);
    let allow = "protocol.file.allow=always";
    git(&app, &["-c", allow, "submodule", "add", from, "libs/part"]);
    git(&dir.join("store.git"), &["worktree", "add", "../wt"]);
    for (folder, name) in [("app/libs/part", "app/libs/part"), ("wt", "store")] {
        let tree = at_head(&dir.join(folder)).await;
        assert_eq!(tree.project, dir.join(name));
    }
}

#[tokio::test]
async fn preview_limits_cover_binary_long_and_oversized_files_on_both_sides() {
    let repo = repo();
    let root = repo.path().canonicalize().unwrap();
    let tree = at_head(&root).await;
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
    let later = at_head(&root).await;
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
