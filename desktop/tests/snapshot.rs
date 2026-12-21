// Compiled into the offline macOS fixture only.
#[tauri::command]
async fn fixture_snapshot(window: WebviewWindow, name: String) -> Result<(), String> {
    use std::ffi::{CString, c_char, c_void};
    unsafe extern "C" {
        fn fern_test_snapshot(web: *mut c_void, output: *const c_char);
    }
    if name.len() > 64 || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
        return Err("Invalid frame".into());
    }
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../visual");
    std::fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    let file = root.join(format!("{name}.png"));
    let dest = CString::new(file.as_os_str().as_encoded_bytes()).map_err(|e| e.to_string())?;
    window
        .with_webview(move |view| {
            // SAFETY: Tauri supplies its live WKWebView on the UI thread. The native
            // function copies the file name into an NSString before returning.
            unsafe { fern_test_snapshot(view.inner(), dest.as_ptr()) };
        })
        .map_err(|e| e.to_string())?;
    for _ in 0..100 {
        if file.is_file() {
            return Ok(());
        }
        tokio::time::sleep(std::time::Duration::from_millis(30)).await;
    }
    Err("Missing snapshot".into())
}
