//! Opens pages in the browser, and a folder in the file manager.
use super::Result;
use reqwest::Url;
use std::path::PathBuf;
use tokio::process::Command;

pub(crate) const OPENER: &str = if cfg!(target_os = "macos") {
    "/usr/bin/open"
} else {
    "/usr/bin/xdg-open"
};

fn web(href: &str) -> Option<Url> {
    if href.len() > 8192 || href.contains(['\\', '\0', '\r', '\n']) {
        return None;
    }
    let url = Url::parse(href).ok()?;
    let plain = url.username().is_empty() && url.password().is_none();
    (url.scheme() == "https" && url.host().is_some() && plain).then_some(url)
}

#[tauri::command]
pub async fn open_reference(href: String) -> Result<()> {
    open(web(&href).ok_or("Choose an HTTPS link.")?).await
}

/// Opens one of Heldout's own pages.
#[tauri::command]
pub async fn open_page(page: String) -> Result<()> {
    open(heldout_page(&page).ok_or("Heldout has no such page.")?).await
}

fn heldout_page(page: &str) -> Option<Url> {
    let known = ["privacy", "terms"].contains(&page);
    known
        .then(|| Url::parse(&format!("https://heldout.app/{page}")).ok())
        .flatten()
}

pub(crate) async fn open_folder(folder: PathBuf) -> Result<()> {
    open(Url::from_directory_path(folder).map_err(|()| "Could not open this folder.")?).await
}

async fn open(url: Url) -> Result<()> {
    match Command::new(OPENER).arg(url.as_str()).status().await {
        Ok(status) if status.success() => Ok(()),
        _ => Err("Could not open that reference on this computer.".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_heldout_pages_open_by_name() {
        for (page, url) in [
            ("privacy", Some("https://heldout.app/privacy")),
            ("terms", Some("https://heldout.app/terms")),
            ("", None),
            ("../x", None),
            ("https://example.org", None),
        ] {
            assert_eq!(heldout_page(page).as_ref().map(Url::as_str), url, "{page}");
        }
    }
    #[test]
    fn only_https_links_open_in_the_browser() {
        for href in [
            "javascript:alert(1)",
            "https://user@example.org",
            "http://example.org",
            "data:,",
            "file:///etc/hosts",
            "//example.org",
            "/",
            "-n",
            "src/main.rs",
        ] {
            assert_eq!(web(href), None, "{href}");
        }
        assert!(web("https://example.org/page#topic").is_some());
    }
}
