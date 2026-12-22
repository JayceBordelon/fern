// Viewer content is returned only to the requesting window. No snapshots on disk.
use super::{Code, Side, TIMEOUT, git, registered};
use crate::chat::{Chat, reference};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    time::Duration,
};
use tauri::State;

const IMAGE_LIMIT: usize = 8 * 1024 * 1024;
const MISSING: &str = "File removed or outside this workspace.";
const PRIVATE: &str = "Private file.";
const BINARY: &str = "Binary file.";
type Result<T> = std::result::Result<T, String>;

#[derive(Deserialize)]
pub struct Request {
    run: String,
    key: Option<u64>,
    agent: Option<String>,
    path: String,
    view: Option<String>,
}

struct File {
    root: PathBuf,
    path: String,
    agent: String,
}

fn extension(path: &str) -> String {
    Path::new(path)
        .extension()
        .and_then(|v| v.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase()
}

fn image_type(ext: &str) -> Option<&'static str> {
    Some(match ext {
        "png" => "png",
        "jpg" | "jpeg" => "jpeg",
        "gif" => "gif",
        "webp" => "webp",
        "svg" => "svg+xml",
        _ => return None,
    })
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
        let mut result = json!({"title":title,"path":self.path,"agent":self.agent});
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
        let ext = extension(&self.path);
        let image = image_type(&ext).filter(|_| !source || ext != "svg");
        let cap = if image.is_some() {
            IMAGE_LIMIT
        } else {
            git::LIMIT
        };
        let bytes = git::read_file(&self.root, &self.path, cap);
        match bytes {
            Ok(Some(data)) => {
                if let Some(mime) = image {
                    result["kind"] = "image".into();
                    result["data"] =
                        format!("data:image/{mime};base64,{}", STANDARD.encode(data)).into();
                } else if !data.contains(&0)
                    && let Ok(text) = String::from_utf8(data)
                {
                    result["kind"] = match ext.as_str() {
                        "html" | "htm" if !source => "html",
                        "md" | "markdown" if !source => "markdown",
                        _ => "source",
                    }
                    .into();
                    result["text"] = text.into();
                } else {
                    result["notice"] = BINARY.into();
                }
            }
            Ok(None) => return Err(MISSING.into()),
            Err(reason) => result["notice"] = reason.into(),
        }
        if result["notice"].is_string() {
            result["kind"] = "notice".into();
        }
        Ok(result)
    }
}

impl Request {
    // A relative path has exactly one root. An absolute link may identify a
    // registered worker, but never a different worker than the one requested.
    async fn resolve(&self, chat: &Chat) -> Result<File> {
        let workspace = chat.workspace(&self.run, self.key).await?;
        let path = self.path.clone();
        if path.is_empty() || path.len() > 8192 || path.contains('\0') || path.starts_with("//") {
            return Err(MISSING.into());
        }
        let agent = self.agent.as_deref().unwrap_or("lead");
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
                if id == "lead" && workspace.is_some() {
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
            roots
                .iter()
                .find_map(|(id, root)| File::resolve(root, id, &path))
        })
        .await
        .ok()
        .flatten()
        .ok_or_else(|| MISSING.into())
    }
}

#[tauri::command]
pub async fn view_load(
    chat: State<'_, Chat>,
    code: State<'_, Code>,
    request: Request,
) -> Result<Value> {
    if request.view.as_deref() == Some("diff") {
        chat.workspace(&request.run, request.key).await?;
        // Deleted files have no destination on disk. Git verifies their names
        // against the registered checkout and reads the old blob by its base.
        let author = request.agent.as_deref().unwrap_or("lead");
        let tree = code
            .trees(&request.run, Some(author))
            .await?
            .remove(author)
            .ok_or(MISSING)??;
        let path = Path::new(&request.path)
            .strip_prefix(&tree.path)
            .unwrap_or(Path::new(&request.path));
        let name = path
            .to_str()
            .filter(|p| git::safe(p) && !git::private(p))
            .ok_or(MISSING)?;
        let text = tokio::time::timeout(Duration::from_secs(4), tree.preview(name, Side::Diff))
            .await
            .map_err(|_| TIMEOUT)??;
        let reveal = File::resolve(&tree.path, author, name).is_some_and(|f| f.target().is_file());
        return Ok(
            json!({"kind":"diff","title":path.file_name().and_then(|s| s.to_str()),"path":name,"text":text,"agent":author,"reveal":reveal}),
        );
    }
    let file = request.resolve(&chat).await?;
    let source = request.view.as_deref() == Some("file");
    tokio::task::spawn_blocking(move || file.read(source))
        .await
        .map_err(|_| MISSING)?
}

#[tauri::command]
pub async fn view_reveal(chat: State<'_, Chat>, request: Request, browser: bool) -> Result<()> {
    let file = request.resolve(&chat).await?;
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

    #[test]
    fn caps_include_the_last_byte_and_svg_source_uses_the_text_cap() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let read = |name: &str, bytes: &[u8], source| {
            fs::write(root.join(name), bytes).unwrap();
            File::resolve(&root, "lead", name)
                .unwrap()
                .read(source)
                .unwrap()
        };
        let bytes = vec![b'a'; IMAGE_LIMIT + 1];
        assert_eq!(read("a.ts", &bytes[..git::LIMIT], false)["kind"], "source");
        assert_eq!(
            read("a.html", &bytes[..git::LIMIT + 1], false)["kind"],
            "notice"
        );
        assert_eq!(
            read("a.svg", &bytes[..git::LIMIT + 1], true)["kind"],
            "notice"
        );
        let image = read("a.svg", &bytes[..IMAGE_LIMIT], false);
        assert!(
            image["data"]
                .as_str()
                .unwrap()
                .starts_with("data:image/svg+xml;base64,")
        );
        assert_eq!(read("a.jpg", &bytes, false)["kind"], "notice");
        assert_eq!(read("a.HTML", b"<b>hi</b>", false)["kind"], "html");
        assert_eq!(read("a.HTML", b"<b>hi</b>", true)["kind"], "source");
        let binary = read("a.dat", &[0, 1, 2], false);
        assert_eq!(binary["notice"], BINARY);
        assert_eq!(binary["reveal"], true);
    }
}
