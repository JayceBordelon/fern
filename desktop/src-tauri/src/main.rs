mod capture;
mod chat;
mod code;
mod console;
mod diagnostics;
mod dock;
mod history;
mod live;
mod paths;
#[cfg(feature = "preview-ledger")]
mod prices;
mod pty;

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
async fn live_reply(
    live: State<'_, Live>,
    run: String,
    worker: String,
    message: String,
    re: i64,
) -> Result<i64, String> {
    live.reply(&run, &worker, &message, re).await
}

#[tauri::command]
async fn render_failed(driver: String) {
    diagnostics::record(&driver, "render", "markdown_fallback").await;
}
#[tauri::command]
async fn recent_failures() -> serde_json::Value {
    diagnostics::recent().await
}
fn main() {
    fern::configure_ports().expect("invalid Fern daemon ports");
    let mut context = tauri::generate_context!();
    context.package_info_mut().version = fern::VERSION.parse().expect("release version");
    context.config_mut().version = Some(fern::VERSION.into());
    let app = tauri::Builder::default()
        .manage(Live::new())
        .manage(pty::Console::default())
        .manage(chat::Chat::default())
        .manage(code::Code::default())
        .invoke_handler(tauri::generate_handler![
            console::console_open,
            console::console_input,
            console::console_resize,
            console::console_close,
            recent_failures,
            dock::dock_icon,
            render_failed,
            follow,
            live_reply,
            code::code_files,
            code::code_preview,
            history::local_data,
            history::discover_connections,
            chat::chat_action,
            chat::chat_handoff,
            chat::chat_close,
            chat::chat_info,
            chat::chat_open,
            chat::reference::open_reference,
            chat::choose_workspace
        ])
        .setup(|app| {
            let window = app.config().app.windows[0].clone();
            let _view = WebviewWindowBuilder::from_config(app, &window)?
                .initialization_script(format!(
                    "window.fernPalette = {};",
                    include_str!("../../../cli/assets/palette.json")
                ))
                .on_navigation(|url| url.scheme() == "tauri" && url.host_str() == Some("localhost"))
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
                _view.with_webview(|view| {
                    use webkit2gtk::{HardwareAccelerationPolicy, SettingsExt, WebViewExt};
                    if let Some(settings) = WebViewExt::settings(&view.inner()) {
                        settings
                            .set_hardware_acceleration_policy(HardwareAccelerationPolicy::Never);
                    }
                })?;
            }
            Ok(())
        })
        .build(context)
        .expect("failed to build Fern");
    app.run(|app, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            use tauri::Manager;
            app.state::<pty::Console>().shutdown();
            tauri::async_runtime::block_on(app.state::<chat::Chat>().shutdown());
        }
        #[cfg(target_os = "macos")]
        dock::on_event(app, event);
    });
}
