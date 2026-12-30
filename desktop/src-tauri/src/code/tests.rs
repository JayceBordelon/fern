use super::*;
use std::{
    collections::BTreeMap, fs, os::unix::fs::symlink, path::Path, process::Command,
    time::SystemTime,
};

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

async fn open(place: Value) -> Checkout {
    Checkout::open(&place).await.unwrap()
}

async fn at_head(root: &Path) -> Checkout {
    let base = git(root, &["rev-parse", "HEAD"]);
    open(json!({"path":root,"base":base})).await
}

fn untracked(root: &Path, names: &[&str]) -> Value {
    let files = names
        .iter()
        .map(|name| (*name, git::modified(&root.join(name))));
    json!(files.collect::<BTreeMap<_, _>>())
}

const NONE: Result<String> = Err("No changes in this run.");

#[tokio::test]
async fn committed_staged_and_untracked_changes_are_compared_to_the_base() {
    let repo = repo();
    let root = repo.path().canonicalize().unwrap();
    let tree = at_head(&root).await;
    fs::write(root.join("src/main.rs"), "fn start() {}\n").unwrap();
    git(&root, &["commit", "-am", "chat"]);
    git(&root, &["rm", "old"]);
    fs::write(root.join("ignored"), "secret").unwrap();
    fs::write(root.join(".env"), "TOKEN=1\n").unwrap();
    let name = "src/[notes] new.js";
    fs::write(root.join(name), "const x = 1").unwrap();
    fs::write(root.join("staged"), "added\n").unwrap();
    git(&root, &["add", "staged"]);
    fs::write(root.join("src/main.rs"), "fn run() {}\n").unwrap();
    for (path, part) in [
        ("src/main.rs", "-fn main() {}\n+fn run() {}"),
        (name, "+const x = 1"),
        ("staged", "+added"),
        ("old", "-gone"),
    ] {
        let patch = tree.diff(path).await.unwrap();
        assert!(patch.contains(part), "{path} {patch}");
    }
    for path in ["ignored", ".gitignore", "src"] {
        assert_eq!(tree.diff(path).await, NONE, "{path}");
    }
    assert_eq!(tree.diff(".env").await, Err("Private file."));
}

#[tokio::test]
async fn edits_from_before_the_first_message_are_not_changes() {
    let repo = repo();
    let root = repo.path().canonicalize().unwrap();
    fs::write(root.join("old"), "my edit\n").unwrap();
    let base = git(&root, &["stash", "create"]);
    let names = ["notes", "added", "draft"];
    for name in &names {
        fs::write(root.join(name), "mine\n").unwrap();
    }
    let untracked = untracked(&root, &names);
    let tree = open(json!({"path":root,"base":base,"untracked":untracked})).await;
    for name in names.iter().chain(&["old"]) {
        assert_eq!(tree.diff(name).await, NONE, "{name}");
    }

    fs::write(root.join("old"), "agent edit\n").unwrap();
    fs::write(root.join("draft"), "agent draft\n").unwrap();
    let later = SystemTime::now() + Duration::from_secs(5);
    let draft = fs::File::options().append(true).open(root.join("draft"));
    draft.unwrap().set_modified(later).unwrap();
    git(&root, &["add", "added"]);
    git(&root, &["commit", "-am", "lead"]);
    for name in ["notes", "added"] {
        assert_eq!(tree.diff(name).await, NONE, "{name}");
    }
    let patch = tree.diff("old").await.unwrap();
    assert!(patch.contains("-my edit\n+agent edit"), "{patch}");
    let patch = tree.diff("draft").await.unwrap();
    assert!(patch.contains("+agent draft"), "{patch}");
}

#[tokio::test]
async fn only_the_open_session_reaches_git() {
    let code = Code::default();
    code.show("r").await;
    assert_eq!(code.places("other").await.err(), Some(CLOSED));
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
    let show = async |path: &str| tree.diff(path).await.unwrap();
    assert!(show("src/:(glob)*").await.contains("+literal"));
    assert!(show("main.rs").await.contains("-another\n+outside"));
    let patch = show("src/main.rs").await;
    assert!(patch.contains("+++ b/src/main.rs") && patch.contains("-fn main() {}\n+new"));

    // What the chat names starts where the chat did, and never means the file of that name at the root.
    let absolute = |name: &str| root.join(name).to_str().unwrap().to_owned();
    for (asked, path) in [
        ("main.rs", Some("src/main.rs")),
        (&*absolute("src/main.rs"), Some("src/main.rs")),
        (&*absolute("main.rs"), Some("main.rs")),
        ("../main.rs", None),
        ("/other", None),
        (".git/config", None),
        ("a/", None),
        ("", None),
    ] {
        assert_eq!(tree.name(asked).as_deref(), path, "{asked}");
    }
    for path in [
        "src/link",
        "src/parent/main.rs",
        "../other",
        "/other",
        "*",
        "old",
        "main.rs\0",
    ] {
        assert!(tree.diff(path).await.is_err(), "{path}");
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
    let names = [
        "draft",
        "edited",
        "fresh",
        "old",
        "web/draft",
        "web/fresh",
        "web/notes",
    ];
    // In a list of an older Heldout, this name means the file in the folder of the chat.
    let changed = async |place: &Value| {
        let (tree, mut found) = (open(place.clone()).await, Vec::new());
        for name in names {
            if tree.diff(name).await.is_ok() {
                found.push(name);
            }
        }
        found
    };
    assert!(changed(&old).await.is_empty() && changed(&new).await.is_empty());

    let later = SystemTime::now() + Duration::from_secs(5);
    for name in ["edited", "web/draft"] {
        let file = fs::File::options().append(true).open(root.join(name));
        file.unwrap().set_modified(later).unwrap();
    }
    fs::write(root.join("old"), "agent\n").unwrap();
    fs::write(root.join("fresh"), "agent\n").unwrap();
    fs::write(web.join("fresh"), "agent\n").unwrap();
    // Nobody knows which new files elsewhere are the user's, so an old chat shows none of them.
    let known = ["old", "web/draft", "web/fresh"];
    assert_eq!(changed(&old).await, known);
    assert_eq!(
        changed(&new).await,
        ["edited", "fresh", "old", "web/draft", "web/fresh"]
    );
    git(&root, &["add", "."]);
    git(&root, &["commit", "-m", "all"]);
    assert_eq!(changed(&old).await, known);
}

#[tokio::test]
async fn binary_and_oversized_files_have_no_diff_on_either_side() {
    let repo = repo();
    let root = repo.path().canonicalize().unwrap();
    let tree = at_head(&root).await;
    for (name, content, reason) in [
        ("binary", vec![0, 1], "Binary"),
        ("nonutf8", vec![255], "Binary"),
        ("huge", vec![b'x'; git::LIMIT + 1], "Too large"),
    ] {
        fs::write(root.join(name), content).unwrap();
        let said = tree.diff(name).await.unwrap_err();
        assert!(said.starts_with(reason), "{name} {said}");
    }
    git(&root, &["add", "."]);
    git(&root, &["commit", "-m", "larger"]);
    let later = at_head(&root).await;
    fs::remove_file(root.join("huge")).unwrap();
    let said = later.diff("huge").await.unwrap_err();
    assert!(said.starts_with("Too large"), "{said}");
}
