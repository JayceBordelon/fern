//! Share the same destination check for chat links, previews and explicit reveals.
use super::{Chat, Result};
use reqwest::Url;
use std::path::{Path, PathBuf};
use tauri::State;
use tokio::process::Command;

#[derive(Debug, PartialEq)]
enum Destination {
    Web(Url),
    File(PathBuf),
}

fn destination(root: &Path, href: &str) -> Option<Destination> {
    if href.is_empty()
        || href.len() > 8192
        || href.contains(['\\', '\0', '\r', '\n'])
        || href.starts_with("//")
    {
        return None;
    }
    let base = Url::from_directory_path(root).ok()?;
    let url = base.join(href).ok()?;
    if url.scheme() == "https"
        && url.host().is_some()
        && url.username().is_empty()
        && url.password().is_none()
    {
        return Some(Destination::Web(url));
    }
    if url.scheme() != "file" || url.host().is_some() || url.query().is_some() {
        return None;
    }
    // URL conversion drops #Lx-Ly. File references may also use path:line:column.
    let file = url.to_file_path().ok()?;
    let path = file.to_str()?.split(':').next()?;
    file_destination(root, Path::new(path)).map(Destination::File)
}

// Viewer paths are already decoded and can contain literal URL punctuation.
pub(crate) fn file_destination(root: &Path, path: &Path) -> Option<PathBuf> {
    if !root.is_absolute() || root.canonicalize().ok()? != root {
        return None;
    }
    let resolved = root.join(path).canonicalize().ok()?;
    resolved.starts_with(root).then_some(resolved)
}

#[tauri::command]
pub async fn open_reference(chat: State<'_, Chat>, key: u64, href: String) -> Result<()> {
    let root = chat
        .0
        .lock()
        .await
        .as_ref()
        .filter(|s| s.key == key)
        .ok_or("Reopen this chat to follow the link.")?
        .workspace
        .clone();
    let dest = tokio::task::spawn_blocking(move || destination(&root, &href))
        .await
        .ok()
        .flatten()
        .ok_or("Choose an HTTPS link or an existing file inside this workspace.")?;
    open(dest, false).await
}

/// Opens one of Fern's own pages, which needs no chat.
#[tauri::command]
pub async fn open_page(page: String) -> Result<()> {
    let url = fern_page(&page).ok_or("Fern has no such page.")?;
    open(Destination::Web(url), false).await
}

fn fern_page(page: &str) -> Option<Url> {
    let known = ["privacy", "terms"].contains(&page);
    known
        .then(|| Url::parse(&format!("https://fern-agent.com/{page}")).ok())
        .flatten()
}

pub(crate) async fn reveal(file: PathBuf, browser: bool) -> Result<()> {
    open(Destination::File(file), browser).await
}

async fn open(dest: Destination, browser: bool) -> Result<()> {
    #[cfg(target_os = "macos")]
    let mut cmd = Command::new("/usr/bin/open");
    #[cfg(target_os = "linux")]
    let mut cmd = Command::new("/usr/bin/xdg-open");
    match dest {
        Destination::Web(url) => cmd.arg(url.as_str()),
        Destination::File(file) if browser => {
            let url = Url::from_file_path(file).map_err(|_| "Could not open this file.")?;
            cmd.arg(url.as_str())
        }
        #[cfg(target_os = "macos")]
        Destination::File(file) => cmd.arg("-R").arg(file),
        #[cfg(target_os = "linux")]
        Destination::File(file) => cmd.arg(if file.is_dir() {
            file.as_path()
        } else {
            file.parent().ok_or("The file has no containing folder.")?
        }),
    };
    match cmd.status().await {
        Ok(status) if status.success() => Ok(()),
        _ => Err("Could not open that reference on this computer.".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_fern_pages_open_without_a_chat() {
        for (page, url) in [
            ("privacy", Some("https://fern-agent.com/privacy")),
            ("terms", Some("https://fern-agent.com/terms")),
            ("", None),
            ("../x", None),
            ("https://example.org", None),
        ] {
            assert_eq!(fern_page(page).as_ref().map(Url::as_str), url, "{page}");
        }
    }
    #[test]
    fn only_reveal_existing_workspace_paths_or_https() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR"))
            .canonicalize()
            .unwrap();
        for href in [
            "src/main.rs#L2-L6",
            "src/main.rs:23:5",
            "src/ma%69n.rs",
            &format!("file://{}/src/main.rs#L1", root.display()),
        ] {
            assert_eq!(
                destination(&root, href),
                Some(Destination::File(root.join("src/main.rs")))
            );
        }
        for href in [
            "javascript:alert(1)",
            "https://user@example.org",
            "data:,",
            "file://host/etc",
            "//example.org",
            "/",
            "../README.md",
            "src/missing.rs",
        ] {
            assert_eq!(destination(&root, href), None, "{href}");
        }
        assert!(matches!(
            destination(&root, "https://example.org/page#topic"),
            Some(Destination::Web(_))
        ));
        let external = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir(&external).unwrap();
        std::os::unix::fs::symlink(root.join("src/main.rs"), external.join("link")).unwrap();
        assert_eq!(destination(&external.canonicalize().unwrap(), "link"), None);
        std::fs::remove_dir_all(external).unwrap();
    }
}
