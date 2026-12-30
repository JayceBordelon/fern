//! The Intel app also opens on Apple silicon, through Rosetta. The start screen then links the right one.

#[tauri::command]
pub fn translated() -> bool {
    heldout::chip::translated()
}

#[tauri::command]
pub async fn download_native() -> Result<(), &'static str> {
    let opened = tokio::process::Command::new("/usr/bin/open")
        .arg(
            "https://github.com/JayceBordelon/heldout/releases/latest/download/Heldout-Desktop-arm64.dmg",
        )
        .status()
        .await;
    match opened {
        Ok(status) if status.success() => Ok(()),
        _ => Err("Could not open the download in your browser."),
    }
}
