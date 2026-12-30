mod account;
mod chat;
mod code;
mod diagnostics;
mod dock;
mod history;
mod live;
mod paths;
mod session;
mod settings;
mod translated;
mod window;

use live::Live;
use tauri::{Emitter, State, WebviewWindow, WebviewWindowBuilder, webview::NewWindowResponse};

#[tauri::command]
async fn follow(
    live: State<'_, Live>,
    window: WebviewWindow,
    run: String,
) -> Result<(), &'static str> {
    if run.is_empty() {
        live.detach().await;
        return Ok(());
    }
    live.follow(run, move |event, payload| {
        let _ = window.emit(event, payload);
    })
    .await
}

#[tauri::command]
async fn render_failed(driver: String) {
    diagnostics::record(&driver, "render", "markdown_fallback").await;
}
#[tauri::command]
async fn recent_failures() -> serde_json::Value {
    diagnostics::recent().await
}

// The policy covers frames too. The viewer writes an HTML page into one and shows a PDF in
// another, each from bytes it already holds.
fn navigable(url: &tauri::Url) -> bool {
    url.scheme() == "tauri" && url.host_str() == Some("localhost")
        || url.as_str() == "about:srcdoc"
        || url.as_str().starts_with("data:application/pdf;base64,")
        || cfg!(dev) && url.scheme() == "http" && url.host_str() == Some("localhost")
}

#[test]
fn only_the_app_and_its_own_previews_can_load() {
    let open = |url: &str| navigable(&url.parse().unwrap());
    for good in [
        "tauri://localhost/index.html",
        "about:srcdoc",
        "data:application/pdf;base64,JVBERi0=",
    ] {
        assert!(open(good), "{good}");
    }
    for bad in [
        "https://example.org",
        "tauri://other/index.html",
        "about:blank",
        "data:text/html,hi",
        "data:application/pdfx;base64,a",
        "file:///etc/hosts",
        "blob:tauri://localhost/1",
        "http://localhost:1420/",
    ] {
        assert!(!open(bad), "{bad}");
    }
}

fn configure() -> Result<(), String> {
    heldout::configure_ports().map_err(|e| e.to_string())?;
    // The engine and its children can have different working directories.
    for name in ["HELDOUT_HOME", "HELDOUT_MEMORY"] {
        if std::env::var_os(name).is_some_and(|dir| !std::path::Path::new(&dir).is_absolute()) {
            return Err(format!("Set {name} to an absolute folder path."));
        }
    }
    if std::env::var_os("HELDOUT_HOME").is_some() {
        // sockaddr_un needs a trailing NUL. Count the encoded bytes, including the socket name.
        let limit = std::mem::size_of::<libc::sockaddr_un>()
            - std::mem::offset_of!(libc::sockaddr_un, sun_path)
            - 1;
        let state = heldout::state_dir();
        if state.join("ipc/desktop.sock").as_os_str().len() > limit {
            return Err(format!(
                "Choose a shorter HELDOUT_HOME. The full path to ipc/desktop.sock must fit in {limit} bytes."
            ));
        }
        std::fs::create_dir_all(state)
            .map_err(|e| format!("Could not open the HELDOUT_HOME folder. {e}"))?;
    }
    Ok(())
}

fn main() {
    let claim = || window::claim(&heldout::state_dir(), chat::asked_workspace().as_deref());
    let only = match configure().and_then(|()| claim()) {
        Ok(Some(only)) => only,
        Ok(None) => return,
        Err(message) => {
            rfd::MessageDialog::new()
                .set_level(rfd::MessageLevel::Error)
                .set_title("Heldout could not start")
                .set_description(message)
                .show();
            return;
        }
    };
    let mut context = tauri::generate_context!();
    context.package_info_mut().version = heldout::VERSION.parse().expect("release version");
    context.config_mut().version = Some(heldout::VERSION.into());
    let app = tauri::Builder::default()
        .manage(Live::new())
        .manage(chat::Chat::default())
        .manage(code::Code::default())
        .manage(session::Bridge::default())
        .manage(account::SignIn::default())
        .invoke_handler(tauri::generate_handler![
            recent_failures,
            account::sign_in,
            account::sign_in_cancel,
            account::account,
            account::sign_out,
            settings::awake,
            settings::results,
            settings::agent_failures,
            settings::client_status,
            settings::stop_all,
            dock::dock_icon,
            render_failed,
            translated::translated,
            translated::download_native,
            follow,
            code::viewer::view_load,
            code::viewer::view_reveal,
            code::code_files,
            code::code_preview,
            history::local_data,
            history::open_notes,
            history::discover_connections,
            session::session,
            session::session_open,
            chat::chat_info,
            chat::reference::open_page,
            chat::reference::open_reference,
            chat::choose_workspace
        ])
        .setup(move |app| {
            let window = app.config().app.windows[0].clone();
            let view = WebviewWindowBuilder::from_config(app, &window)?
                .on_navigation(navigable)
                .on_new_window(|_, _| NewWindowResponse::Deny)
                .build()?;
            // Without a render device, emulating GPU composition on the CPU
            // can cost several frames per update. Keep the platform default on
            // hardware desktops and honor an explicit WebKit preference.
            #[cfg(target_os = "linux")]
            if std::env::var_os("WEBKIT_DISABLE_COMPOSITING_MODE").is_none()
                && !["/dev/dri", "/dev/nvidiactl", "/dev/dxg"]
                    .iter()
                    .any(|path| std::path::Path::new(path).exists())
            {
                view.with_webview(|view| {
                    use webkit2gtk::{HardwareAccelerationPolicy, SettingsExt, WebViewExt};
                    if let Some(settings) = WebViewExt::settings(&view.inner()) {
                        settings
                            .set_hardware_acceleration_policy(HardwareAccelerationPolicy::Never);
                    }
                })?;
            }
            only.listen(move |workspace| {
                let _ = view.unminimize();
                let _ = view.set_focus();
                let _ = view.emit("launched-again", workspace);
            });
            Ok(())
        })
        .build(context)
        .expect("failed to build Heldout");
    app.run(|_app, _event| {
        #[cfg(target_os = "macos")]
        dock::on_event(_app, _event);
    });
}

#[test]
fn isolated_startup() {
    // Ports are set once per process. Keep the test runner's environment intact.
    if let Ok(expected) = std::env::var("TEST_HELDOUT_STARTUP") {
        let result = configure();
        if expected.is_empty() {
            result.unwrap();
            assert_eq!(heldout::daemon_url(), "http://127.0.0.1:58123");
            assert_eq!(heldout::state_dir(), std::env::temp_dir());
            assert_eq!(heldout::config_dir(), heldout::state_dir());
        } else {
            assert!(result.unwrap_err().contains(&expected));
        }
        return;
    }
    let home = std::env::temp_dir();
    let long = home.join("é".repeat(64));
    let exe = std::env::current_exe().unwrap();
    for (dir, http, otlp, error) in [
        (home.as_path(), "58123", "58124", ""),
        (&home, "0", "58124", "HELDOUT_HTTP_PORT"),
        (&home, "58123", "bad", "HELDOUT_OTLP_PORT"),
        (&home, "58123", "58123", "must differ"),
        (&long, "58123", "58124", "bytes"),
        (&exe, "58123", "58124", "HELDOUT_HOME"),
        (std::path::Path::new(""), "58123", "58124", "HELDOUT_HOME"),
    ] {
        let child = std::process::Command::new(&exe)
            .args(["--exact", "isolated_startup"])
            .env("TEST_HELDOUT_STARTUP", error)
            .env("HELDOUT_HOME", dir)
            .env("HELDOUT_HTTP_PORT", http)
            .env("HELDOUT_OTLP_PORT", otlp)
            .output()
            .unwrap();
        assert!(
            child.status.success(),
            "{}",
            String::from_utf8_lossy(&child.stdout)
        );
    }
}
