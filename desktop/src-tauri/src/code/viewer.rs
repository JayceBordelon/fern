// Viewer content is returned only to the requesting window. No snapshots on disk.
use super::preview::{Kind, Unpacked};
use super::{Checkout, Code, Side, TIMEOUT, git, preview, registered};
use crate::chat::{Chat, reference};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    fs,
    io::{BufReader, Read, Seek},
    path::{Path, PathBuf},
    time::Duration,
};
use tauri::State;

const MISSING: &str = "File removed or outside this project.";
const REMOVED: &str = "The worktree with this file was removed.";
const PRIVATE: &str = "Private file.";
const DAMAGED: &str = "Could not read this archive.";
const LARGE: &str = "Too large to preview.";
// A notebook keeps its pictures inside its text.
const NOTEBOOK_LIMIT: usize = 16 * 1024 * 1024;
type Result<T> = std::result::Result<T, String>;

#[derive(Deserialize)]
pub struct Request {
    run: String,
    agent: Option<String>,
    path: String,
    /// The path starts at the root of the repository, as in the list of changes.
    #[serde(default)]
    rooted: bool,
    view: Option<String>,
}

struct File {
    root: PathBuf,
    path: String,
    agent: String,
    /// Leads from the root of the repository to `root`.
    above: String,
    /// Leads from there to the folder where the chat or the agent started.
    start: String,
}

fn extension(path: &str) -> String {
    Path::new(path)
        .extension()
        .and_then(|v| v.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase()
}

impl File {
    fn resolve(root: &Path, agent: &str, path: &str) -> Option<Self> {
        let target = reference::file_destination(root, Path::new(path))?;
        let relative = target.strip_prefix(root).ok()?.to_str()?;
        if !relative.is_empty() && !git::safe(relative) {
            return None;
        }
        Some(Self {
            root: root.into(),
            path: relative.into(),
            agent: agent.into(),
            above: String::new(),
            start: String::new(),
        })
    }

    fn target(&self) -> PathBuf {
        self.root.join(&self.path)
    }

    fn read(&self, source: bool) -> Result<Value> {
        let file = self.target();
        let title = file
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("Workspace");
        let path = format!("{}{}", self.above, self.path);
        let mut result = json!({"title":title,"path":path,"start":self.start,"agent":self.agent});
        if git::private(&self.path) {
            return Err(PRIVATE.into());
        }
        if file.is_dir() {
            result["kind"] = "folder".into();
            return Ok(result);
        }
        if !file.is_file() {
            return Err(MISSING.into());
        }
        result["reveal"] = true.into();
        let found = match git::open_file(&self.root, &self.path) {
            Ok(Some(file)) => self.show(file, source).ok_or(MISSING)?,
            Ok(None) => return Err(MISSING.into()),
            Err(reason) => json!({"kind":"notice","notice":reason}),
        };
        for (key, value) in found.as_object().into_iter().flatten() {
            result[key] = value.clone();
        }
        Ok(result)
    }

    // An extension picks the preview. Without a known one, the first bytes do.
    fn show(&self, mut file: fs::File, source: bool) -> Option<Value> {
        let size = file.metadata().ok()?.len();
        let ext = extension(&self.path);
        let limit = if ext == "ipynb" {
            NOTEBOOK_LIMIT
        } else {
            git::LIMIT
        };
        let mut head = Vec::new();
        file.by_ref()
            .take(limit as u64)
            .read_to_end(&mut head)
            .ok()?;
        file.rewind().ok()?;
        let named = preview::by_extension(&ext).filter(|_| !source || ext != "svg");
        let mut shown = match named {
            Some(kind) => self.present(kind, &ext, file, size, &head),
            None => self.text(
                head,
                size > limit as u64,
                source,
                |head| match preview::by_content(head) {
                    (_, Some(kind)) => self.present(kind, "", file, size, head),
                    (name, None) => preview::binary(name, head),
                },
            ),
        };
        shown["size"] = size.into();
        Some(shown)
    }

    fn text(
        &self,
        bytes: Vec<u8>,
        capped: bool,
        source: bool,
        otherwise: impl FnOnce(&[u8]) -> Value,
    ) -> Value {
        let (text, encoding) = match preview::text(bytes, capped) {
            Ok(text) => text,
            Err(bytes) => return otherwise(&bytes),
        };
        // Half a page or half a record would only mislead, so a cut file shows its source.
        let kind = match extension(&self.path).as_str() {
            "csv" | "tsv" if !source => "table",
            _ if source || capped => "source",
            "html" | "htm" => "html",
            "md" | "markdown" => "markdown",
            "ipynb" => "notebook",
            "json" | "geojson" | "webmanifest" => "json",
            _ => "source",
        };
        json!({"kind":kind,"text":text,"encoding":encoding,"clipped":capped})
    }

    fn present(&self, kind: Kind, ext: &str, mut file: fs::File, size: u64, head: &[u8]) -> Value {
        let named = match (preview::by_content(head).0, kind) {
            ("Binary file", Kind::Media(kind, _)) => format!("{} {kind}", ext.to_uppercase()),
            (name, _) => name.to_owned(),
        };
        let fallback = |notice: &str| {
            let mut card = preview::binary(&named, head);
            card["notice"] = notice.into();
            card
        };
        match kind {
            Kind::Media(..) if size > preview::MEDIA_LIMIT => fallback(LARGE),
            Kind::Media(kind, mime) => {
                let mut bytes = Vec::new();
                match file.take(preview::MEDIA_LIMIT).read_to_end(&mut bytes) {
                    Ok(_) => {
                        // The card stands in when the webview cannot decode the file.
                        let mut shown = preview::binary(&named, head);
                        shown["kind"] = kind.into();
                        shown["data"] =
                            format!("data:{mime};base64,{}", STANDARD.encode(bytes)).into();
                        shown
                    }
                    Err(_) => fallback(MISSING),
                }
            }
            Kind::Zip => preview::zip(&mut file, ext).unwrap_or_else(|| fallback(DAMAGED)),
            Kind::Tar => preview::tar(BufReader::new(file)).unwrap_or_else(|| fallback(DAMAGED)),
            Kind::Gzip => match preview::gzip(file, git::LIMIT) {
                Some(Unpacked::Listing(list)) => list,
                Some(Unpacked::Bytes(bytes, capped)) => self.text(bytes, capped, true, |head| {
                    preview::binary(preview::by_content(head).0, head)
                }),
                None => fallback(DAMAGED),
            },
        }
    }
}

impl Request {
    // A relative path has exactly one root. An absolute link may identify a
    // registered worker, but never a different worker than the one requested.
    async fn resolve(&self, chat: &Chat, code: &Code) -> Result<File> {
        let workspace = chat.workspace(&self.run).await?;
        let mut path = self.path.clone();
        if path.is_empty() || path.len() > 8192 || path.contains('\0') || path.starts_with("//") {
            return Err(MISSING.into());
        }
        let agent = self.agent.as_deref().unwrap_or("lead");
        let (top, start) = match &workspace {
            Some(folder) if agent == "lead" => git::top(folder).await,
            _ => Default::default(),
        };
        // Everything where the chat started can be viewed, and elsewhere in the repository what changed.
        if agent == "lead" && self.rooted {
            let found = tokio::task::spawn_blocking(move || File::resolve(&top, "lead", &path));
            let mut file = found.await.map_err(|_| MISSING)?.ok_or(MISSING)?;
            match file.path.strip_prefix(&start) {
                Some(inner) => path = inner.into(),
                None => {
                    let tree = code.tree(&self.run, agent).await?;
                    let changed = tree.changed(&file.path);
                    let changed = tokio::time::timeout(Duration::from_secs(4), changed).await;
                    if !changed.map_err(|_| TIMEOUT)?? {
                        return Err(MISSING.into());
                    }
                    file.start = start;
                    return Ok(file);
                }
            }
        }
        let absolute = Path::new(&path).is_absolute();
        let mut roots = Vec::new();
        if agent == "lead"
            && let Some(root) = workspace.as_ref()
        {
            roots.push(("lead".to_owned(), root.clone()));
        }
        let outside = workspace
            .as_ref()
            .is_some_and(|root| !Path::new(&path).starts_with(root));
        if roots.is_empty() || (absolute && self.agent.is_none() && outside) {
            let trees = registered(&self.run).await?;
            for (id, tree) in trees.as_object().ok_or(MISSING)? {
                if id == "lead" {
                    continue;
                }
                if id == agent || (absolute && self.agent.is_none()) {
                    roots.push((
                        id.clone(),
                        PathBuf::from(tree["path"].as_str().ok_or(MISSING)?),
                    ));
                }
            }
        }
        tokio::task::spawn_blocking(move || {
            let file = roots
                .iter()
                .find_map(|(id, root)| File::resolve(root, id, &path));
            // Joining an absolute path to a root gives that path.
            let gone = roots.iter().any(|(id, root)| {
                id != "lead" && root.join(&path).starts_with(root) && !root.exists()
            });
            let mut file = file.ok_or(if gone { REMOVED } else { MISSING })?;
            if file.agent == "lead" {
                (file.above, file.start) = (start.clone(), start);
            }
            Ok::<_, &str>(file)
        })
        .await
        .map_err(|_| MISSING)?
        .map_err(Into::into)
    }
}

async fn diff(tree: &Checkout, author: &str, asked: &str, rooted: bool) -> Result<Value> {
    let name = tree
        .name(asked, rooted)
        .filter(|name| !git::private(tree.locate(name).1))
        .ok_or(MISSING)?;
    let mut shown = json!({"path":name,"start":tree.start,"agent":author});
    let patch = tokio::time::timeout(Duration::from_secs(4), tree.preview(&name, Side::Diff));
    match patch.await.unwrap_or(Err(TIMEOUT)) {
        Ok(text) => {
            let (root, inner) = tree.locate(&name);
            let file = File::resolve(root, author, inner);
            shown["kind"] = "diff".into();
            shown["title"] = name.rsplit('/').next().into();
            shown["text"] = text.into();
            shown["reveal"] = file.is_some_and(|file| file.target().is_file()).into();
        }
        Err(reason) => {
            shown["kind"] = "notice".into();
            shown["notice"] = reason.into();
        }
    }
    Ok(shown)
}

#[tauri::command]
pub async fn view_load(
    chat: State<'_, Chat>,
    code: State<'_, Code>,
    request: Request,
) -> Result<Value> {
    if request.view.as_deref() == Some("diff") {
        chat.workspace(&request.run).await?;
        // Deleted files have no destination on disk. Git verifies their names
        // against the registered checkout and reads the old blob by its base.
        let author = request.agent.as_deref().unwrap_or("lead");
        let tree = code.tree(&request.run, author).await?;
        return diff(&tree, author, &request.path, request.rooted).await;
    }
    let file = request.resolve(&chat, &code).await?;
    let source = request.view.as_deref() == Some("file");
    tokio::task::spawn_blocking(move || file.read(source))
        .await
        .map_err(|_| MISSING)?
}

#[tauri::command]
pub async fn view_reveal(
    chat: State<'_, Chat>,
    code: State<'_, Code>,
    request: Request,
    browser: bool,
) -> Result<()> {
    let file = request.resolve(&chat, &code).await?;
    let target = file.target();
    if git::private(&file.path)
        || !(target.is_dir() || target.is_file())
        || browser
            && (!target.is_file() || !matches!(extension(&file.path).as_str(), "html" | "htm"))
    {
        return Err("Cannot open this destination.".into());
    }
    reference::reveal(target, browser).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, os::unix::fs::symlink};

    #[test]
    fn only_existing_files_in_the_selected_root_can_be_viewed() {
        let dir = tempfile::tempdir().unwrap();
        let parent = dir.path().canonicalize().unwrap();
        let root = parent.join("w1");
        fs::create_dir(&root).unwrap();
        fs::write(root.join("report #1.md"), "local").unwrap();
        fs::write(parent.join("other"), "foreign").unwrap();
        symlink(parent.join("other"), root.join("escape")).unwrap();
        symlink(&parent, root.join("parent")).unwrap();
        let resolve = |name: &str| File::resolve(&root, "w1", name);
        for bad in [
            "escape",
            "parent/other",
            "../other",
            "missing",
            parent.join("other").to_str().unwrap(),
        ] {
            assert!(resolve(bad).is_none(), "{bad}");
        }
        let file = resolve(root.join("report #1.md").to_str().unwrap()).unwrap();
        assert_eq!(file.read(false).unwrap()["kind"], "markdown");
        assert_eq!(file.read(true).unwrap()["text"], "local");
        assert_eq!(resolve(".").unwrap().read(false).unwrap()["kind"], "folder");
        fs::remove_file(file.target()).unwrap();
        symlink(parent.join("other"), file.target()).unwrap();
        let changed = file.read(false).unwrap();
        assert!(changed["text"].is_null() && changed["notice"].is_string());
    }

    /// Says about every run that its checkouts are these.
    fn daemon(home: &Path, places: Value) {
        use std::io::Write;
        use std::os::unix::{fs::PermissionsExt, net::UnixListener};
        let socket = home.join("ipc/desktop.sock");
        fs::create_dir(home.join("ipc")).unwrap();
        fs::set_permissions(home.join("ipc"), fs::Permissions::from_mode(0o700)).unwrap();
        let listener = UnixListener::bind(&socket).unwrap();
        fs::set_permissions(&socket, fs::Permissions::from_mode(0o600)).unwrap();
        // SAFETY: cargo nextest gives each test a process of its own, and nothing else runs yet.
        unsafe { std::env::set_var("HELDOUT_HOME", home) };
        let reply = json!({"ok":true,"data":places}).to_string();
        std::thread::spawn(move || {
            for mut io in listener.incoming().flatten() {
                let mut size = [0; 4];
                io.read_exact(&mut size).unwrap();
                let mut request = vec![0; u32::from_be_bytes(size) as usize];
                io.read_exact(&mut request).unwrap();
                io.write_all(&(reply.len() as u32).to_be_bytes()).unwrap();
                io.write_all(reply.as_bytes()).unwrap();
            }
        });
    }

    #[test]
    fn a_chat_in_a_subfolder_opens_what_changed_in_its_repository_and_nothing_else_there() {
        use crate::chat::Shown;
        use tauri::{Manager, async_runtime::block_on};
        let dir = tempfile::tempdir().unwrap();
        let dir = dir.path().canonicalize().unwrap();
        let root = dir.join("shop");
        let run = |args: &[&str]| {
            let who = ["-c", "user.name=T", "-c", "user.email=t@example.invalid"];
            let mut git = std::process::Command::new("git");
            let done = git.current_dir(&root).args(who).args(args).output();
            let done = done.unwrap();
            assert!(done.status.success(), "{args:?} {done:?}");
            String::from_utf8(done.stdout).unwrap().trim().to_owned()
        };
        fs::create_dir_all(root.join("web/docs")).unwrap();
        for name in ["a.md", "b.md", "web/a.md", "web/b.md", "web/docs/c.md"] {
            fs::write(root.join(name), "old\n").unwrap();
        }
        run(&["init", "-q"]);
        run(&["add", "."]);
        run(&["commit", "-qm1"]);
        let base = run(&["rev-parse", "HEAD"]);
        fs::write(root.join("a.md"), "at the root\n").unwrap();
        fs::write(root.join("web/a.md"), "of the chat\n").unwrap();
        fs::write(root.join(".env"), "TOKEN=1\n").unwrap();
        symlink(dir.join("shop/b.md"), root.join("web/link")).unwrap();
        let web = root.join("web");
        daemon(
            &dir,
            json!({"lead":{"path":web,"base":base,"untracked":{},"outside":{}}}),
        );

        let app = tauri::test::mock_app();
        app.manage(Chat::default());
        app.manage(Code::default());
        let opened = json!({"type":"session","run":"r","workspace":web});
        *block_on(app.state::<Chat>().shown.lock()) = Shown::of(&opened);
        block_on(app.state::<Code>().show("r"));
        let request = |path: &str, rooted: bool, view: &str| -> Request {
            let request = json!({"run":"r","path":path,"rooted":rooted,"view":view});
            serde_json::from_value(request).unwrap()
        };
        let load = |path: &str, rooted: bool, view: &str| {
            block_on(view_load(
                app.state(),
                app.state(),
                request(path, rooted, view),
            ))
        };
        let absolute = web.join("a.md").to_str().unwrap().to_owned();
        for (asked, rooted, path, text) in [
            ("a.md", false, "web/a.md", "of the chat"),
            (&*absolute, false, "web/a.md", "of the chat"),
            ("web/a.md", true, "web/a.md", "of the chat"),
            ("a.md", true, "a.md", "at the root"),
        ] {
            for view in ["diff", "file", "render"] {
                let shown = load(asked, rooted, view).unwrap();
                assert_eq!(
                    (&shown["path"], &shown["start"], &shown["reveal"]),
                    (&json!(path), &json!("web/"), &json!(true)),
                    "{asked} {view}"
                );
                assert!(shown["text"].as_str().unwrap().contains(text), "{shown}");
            }
            // The file manager and the browser get the same one.
            let (chat, code) = (app.state::<Chat>(), app.state::<Code>());
            let file = block_on(request(asked, rooted, "file").resolve(&chat, &code));
            assert_eq!(file.ok().unwrap().target(), root.join(path));
        }
        // A link in a file can go up and down again.
        let linked = load("web/docs/../b.md", true, "file").unwrap();
        assert_eq!(linked["path"], "web/b.md");
        for (path, rooted) in [
            ("../a.md", false),
            ("b.md", true),
            ("web/../b.md", true),
            ("web/link", true),
            ("link", false),
            (".env", true),
            (".git/config", true),
            ("../secret", true),
            ("/etc/hosts", true),
        ] {
            assert!(load(path, rooted, "file").is_err(), "{path}");
        }
        assert!(load(".env", true, "diff").is_err());
        // The name of a file without changes still starts at the root.
        let same = load("b.md", false, "diff").unwrap();
        assert_eq!(
            (&same["kind"], &same["path"]),
            (&json!("notice"), &json!("web/b.md"))
        );
    }

    fn view(name: &str, bytes: &[u8], source: bool) -> Value {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        fs::write(root.join(name), bytes).unwrap();
        let file = File::resolve(&root, "lead", name).unwrap();
        file.read(source).unwrap()
    }

    fn deflate(bytes: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        flate2::read::DeflateEncoder::new(bytes, flate2::Compression::fast())
            .read_to_end(&mut out)
            .unwrap();
        out
    }

    fn gzip(bytes: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        flate2::read::GzEncoder::new(bytes, flate2::Compression::fast())
            .read_to_end(&mut out)
            .unwrap();
        out
    }

    fn zip(files: &[(&str, &str)]) -> Vec<u8> {
        let (mut out, mut table) = (Vec::new(), Vec::new());
        let short = |out: &mut Vec<u8>, n: usize| out.extend((n as u16).to_le_bytes());
        let long = |out: &mut Vec<u8>, n: usize| out.extend((n as u32).to_le_bytes());
        for (name, text) in files {
            let (start, packed) = (out.len(), deflate(text.as_bytes()));
            for (out, magic) in [(&mut out, b"PK\x03\x04"), (&mut table, b"PK\x01\x02")] {
                let entry = magic == b"PK\x01\x02";
                out.extend(magic);
                out.extend(&[0; 4][..if entry { 4 } else { 2 }]);
                short(out, 0);
                short(out, 8);
                out.extend([0; 8]);
                long(out, packed.len());
                long(out, text.len());
                short(out, name.len());
                short(out, 0);
                if entry {
                    out.extend([0; 10]);
                    long(out, start);
                }
                out.extend(name.as_bytes());
            }
            out.extend(packed);
        }
        let start = out.len();
        out.extend(&table);
        out.extend(b"PK\x05\x06\0\0\0\0");
        short(&mut out, files.len());
        short(&mut out, files.len());
        long(&mut out, table.len());
        long(&mut out, start);
        short(&mut out, 0);
        out
    }

    fn tar(files: &[(&str, u8, &[u8])]) -> Vec<u8> {
        let mut out = Vec::new();
        for (name, kind, body) in files {
            let mut head = [0; 512];
            head[..name.len()].copy_from_slice(name.as_bytes());
            head[124..135].copy_from_slice(format!("{:011o}", body.len()).as_bytes());
            head[156] = *kind;
            head[257..263].copy_from_slice(b"ustar\0");
            out.extend(head);
            out.extend(*body);
            out.resize(out.len().next_multiple_of(512), 0);
        }
        out.extend([0; 1024]);
        out
    }

    #[test]
    fn media_keeps_its_bytes_and_names_what_it_is() {
        for (name, kind, start) in [
            ("a.avif", "image", "data:image/avif;base64,"),
            ("a.HEIC", "image", "data:image/heic;base64,"),
            ("a.pdf", "pdf", "data:application/pdf;base64,"),
            ("a.mp3", "audio", "data:audio/mpeg;base64,"),
            ("a.mov", "video", "data:video/quicktime;base64,"),
            ("a.woff2", "font", "data:font/woff2;base64,"),
        ] {
            let shown = view(name, b"\0bytes", false);
            assert_eq!(shown["kind"], kind, "{name}");
            assert!(shown["data"].as_str().unwrap().starts_with(start));
            assert!(shown["hex"].is_string() && shown["size"] == 6);
        }
        // Without an extension the first bytes decide.
        assert_eq!(
            view("picture", b"\x89PNG\r\n\x1a\n\0", false)["kind"],
            "image"
        );
        assert_eq!(view("video.ts", b"G\0\0\0", false)["kind"], "binary");
        assert_eq!(view("video.ts", b"let a", false)["kind"], "source");
    }

    #[test]
    fn text_opens_in_common_encodings_and_only_whole_files_render() {
        for (name, kind) in [
            ("Makefile", "source"),
            ("a.csv", "table"),
            ("a.ipynb", "notebook"),
            ("a.json", "json"),
            ("a.md", "markdown"),
        ] {
            assert_eq!(view(name, b"{}", false)["kind"], kind, "{name}");
            assert_eq!(view(name, b"{}", true)["kind"], "source", "{name}");
        }
        assert_eq!(view("a.txt", b"\xef\xbb\xbfhi", false)["text"], "hi");
        let wide = view("a.txt", b"\xff\xfeh\0i\0", false);
        assert!(wide["text"] == "hi" && wide["encoding"] == "UTF-16");
        let old = view("a.c", b"// caf\xe9\n", false);
        assert!(old["text"] == "// caf\u{e9}\n" && old["encoding"] == "Latin-1");
        assert_eq!(view("a.c", b"caf\xe9\x01", false)["kind"], "binary");
        // A cut lands on a whole line and never inside a character.
        let mut long = "é\n".repeat(git::LIMIT / 3 + 9);
        let shown = view("a.md", long.as_bytes(), false);
        assert!(shown["kind"] == "source" && shown["clipped"] == true);
        assert!(shown["text"].as_str().unwrap().ends_with("é\n"));
        long = "é".repeat(git::LIMIT);
        long.insert(0, 'a');
        assert_eq!(view("a.log", long.as_bytes(), false)["kind"], "source");
    }

    #[test]
    fn archives_are_listed_without_being_unpacked() {
        let files = [("src/", ""), ("src/../../a.rs", "fn main() {}")];
        for name in ["a.zip", "a.jar", "unnamed"] {
            let shown = view(name, &zip(&files), false);
            assert_eq!(shown["kind"], "archive", "{name}");
            assert_eq!(preview::sizes(&shown)["src/../../a.rs"], 12);
            assert_eq!(shown["total"], 2);
        }
        let long = "deep/".repeat(40) + "name";
        let pax = format!("210 path={long}\n");
        let plain = tar(&[
            ("a.txt", b'0', b"hello"),
            ("dir/", b'5', b""),
            ("pax", b'x', pax.as_bytes()),
            ("short", b'0', b"abc"),
        ]);
        for (name, bytes) in [("a.tar", plain.clone()), ("a.tar.gz", gzip(&plain))] {
            let shown = view(name, &bytes, false);
            let sizes = preview::sizes(&shown);
            assert!(sizes["a.txt"] == 5 && sizes[&long] == 3, "{shown}");
            assert_eq!(shown["partial"], false);
        }
        let log = view("a.log.gz", &gzip(b"one\ntwo\n"), false);
        assert!(log["kind"] == "source" && log["text"] == "one\ntwo\n");
    }

    #[test]
    fn damaged_and_oversized_files_fall_back_to_a_card() {
        for name in ["a.zip", "a.tar", "a.tar.gz", "a.docx"] {
            let shown = view(name, b"\0not an archive", false);
            assert_eq!(shown["kind"], "binary", "{name}");
            assert_eq!(shown["notice"], DAMAGED, "{name}");
        }
        let whole = zip(&[("a", "text"), ("b", "text")]);
        for cut in 0..whole.len() - 2 {
            assert_ne!(view("a.zip", &whole[..cut], false)["kind"], "archive");
        }
        // Every changed byte has to end in a listing or a card, never in a panic or a long wait.
        for i in 0..whole.len() {
            let mut bad = whole.clone();
            bad[i] = 0xff;
            assert!(view("a.docx", &bad, false)["kind"].is_string());
        }
        // A small bomb inflates only up to the cap.
        let bomb = view("a.txt.gz", &gzip(&vec![b'a'; 3 * git::LIMIT]), false);
        assert_eq!(bomb["text"].as_str().unwrap().len(), git::LIMIT);
        assert_eq!(bomb["clipped"], true);
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        for name in ["a.mp4", "a.pdf", "a.bin"] {
            let file = fs::File::create(root.join(name)).unwrap();
            file.set_len(preview::MEDIA_LIMIT + 1).unwrap();
            let shown = File::resolve(&root, "lead", name)
                .unwrap()
                .read(false)
                .unwrap();
            assert_eq!(shown["kind"], "binary", "{name}");
            assert!(shown["data"].is_null() && shown["size"] == preview::MEDIA_LIMIT + 1);
        }
    }

    #[test]
    fn office_files_show_their_words_and_first_sheet() {
        let body = "<w:p><w:r><w:t>One &amp; two</w:t></w:r><w:r><w:t xml:space=\"preserve\"> more</w:t></w:r></w:p><w:p/><w:p><w:t>&lol;</w:t></w:p>";
        let word = view("a.docx", &zip(&[("word/document.xml", body)]), false);
        assert_eq!(word["text"], "One & two more\n&lol;");
        let slides = [
            ("ppt/slides/slide10.xml", "<a:p><a:t>Last</a:t></a:p>"),
            ("ppt/slides/slide2.xml", "<a:p><a:t>First</a:t></a:p>"),
        ];
        assert_eq!(
            view("a.pptx", &zip(&slides), false)["text"],
            "First\n\nLast"
        );
        let sheet = [
            (
                "xl/sharedStrings.xml",
                "<si><t>Name</t></si><si><r><t>A</t></r><r><t>da</t></r></si>",
            ),
            (
                "xl/worksheets/sheet1.xml",
                "<row><c r=\"A1\" t=\"s\"><v>0</v></c></row><row><c r=\"A2\" t=\"s\"><v>1</v></c><c r=\"C2\"><v>7</v></c></row>",
            ),
        ];
        let shown = view("a.xlsx", &zip(&sheet), false);
        assert_eq!(shown["rows"], json!([["Name"], ["Ada", "", "7"]]));
        assert_eq!(
            (&shown["clipped"], &word["clipped"]),
            (&json!(false), &json!(false))
        );
    }

    #[test]
    fn a_preview_built_from_many_parts_has_the_limit_of_one_text_file() {
        // Each file is small, but repeats one text many times.
        let long = "x".repeat(30_000);
        let shared = format!("<si><t>{long}</t></si>");
        let cells = "<row>".to_owned() + &"<c t=\"s\"><v>0</v></c>".repeat(100) + "</row>";
        let sheet = [
            ("xl/sharedStrings.xml", &*shared),
            ("xl/worksheets/sheet1.xml", &cells.repeat(100)),
        ];
        let wide = "<row><c r=\"ZZ1\"><v>7</v></c></row>";
        let wide = [("xl/worksheets/sheet1.xml", wide)];
        let page = format!("<a:p><a:t>{long}</a:t></a:p>");
        let names: Vec<_> = (0..90)
            .map(|n| format!("ppt/slides/slide{n}.xml"))
            .collect();
        let slides: Vec<_> = names.iter().map(|name| (&**name, &*page)).collect();
        let lines = format!("<text:p>{long}</text:p>").repeat(90);
        let dirs: Vec<_> = (0..900)
            .map(|n| format!("{n}/{}", "d".repeat(4000)))
            .collect();
        let dirs: Vec<_> = dirs.iter().map(|name| (&**name, "")).collect();
        let entry = "5010 path=".to_owned() + &"p".repeat(4999) + "\n";
        let entries = [("a", b'x', entry.as_bytes()), ("b", b'0', b"")];
        let many: Vec<_> = (0..900).flat_map(|_| entries).collect();
        for (name, bytes, mark) in [
            ("a.xlsx", zip(&sheet), "clipped"),
            ("wide.xlsx", zip(&wide), "clipped"),
            ("a.pptx", zip(&slides), "clipped"),
            ("a.odt", zip(&[("content.xml", &lines)]), "clipped"),
            ("a.zip", zip(&dirs), "partial"),
            ("a.tar.gz", gzip(&tar(&many)), "partial"),
        ] {
            let shown = view(name, &bytes, false);
            assert_eq!(shown[mark], true, "{name}");
            let size = shown.to_string().len();
            assert!(size < 3 * git::LIMIT, "{name}: {size} bytes");
        }
        // A cell can also be longer than what the viewer shows of it.
        let first = view("a.xlsx", &zip(&sheet), false)["rows"][0][0].clone();
        assert!(first.as_str().unwrap().len() > 500);
    }

    #[test]
    fn private_files_stay_private_in_every_format() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        for name in [".env", "id_ecdsa", "a.p12", "server.key", "vault.kdbx"] {
            fs::write(root.join(name), [0, 1]).unwrap();
            let file = File::resolve(&root, "lead", name).unwrap();
            assert_eq!(file.read(false).unwrap_err(), PRIVATE, "{name}");
        }
    }

    #[test]
    fn svg_source_uses_the_text_cap_and_html_only_renders_whole() {
        let bytes = vec![b'a'; git::LIMIT + 1];
        assert_eq!(view("a.ts", &bytes[1..], false)["clipped"], false);
        let cut = view("a.html", &bytes, false);
        assert!(cut["kind"] == "source" && cut["clipped"] == true);
        assert_eq!(view("a.svg", &bytes, true)["kind"], "source");
        assert_eq!(view("a.svg", &bytes, false)["kind"], "image");
        assert_eq!(view("a.HTML", b"<b>hi</b>", false)["kind"], "html");
        assert_eq!(view("a.HTML", b"<b>hi</b>", true)["kind"], "source");
        let binary = view("a.dat", &[0, 1, 2], false);
        assert!(binary["kind"] == "binary" && binary["hex"] == "AAEC");
        assert_eq!(binary["reveal"], true);
        assert_eq!(
            view("a.db", b"SQLite format 3\0", false)["type"],
            "SQLite database"
        );
    }
}
