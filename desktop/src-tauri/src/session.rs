//! Passes the session between the daemon and the page. The daemon owns all of it, so nothing here
//! keeps a message, and a window that opens again shows the same session.
use crate::{
    chat::{Chat, Shown, asked_workspace, failure_code, solo, wait_for_service},
    code::Code,
    paths::find,
};
use serde_json::{Value, json};
use std::time::Duration;
use tauri::{Emitter, State, WebviewWindow};
use tokio::{sync::Mutex, task::JoinHandle, time};

const EVENT: &str = "session-event";

/// The task that follows the session for the window. A new one replaces it.
#[derive(Default)]
pub struct Bridge(Mutex<Option<JoinHandle<()>>>);

fn daemon() -> fern::local::Session {
    fern::local::Session::new(&fern::state_dir())
}

#[tauri::command]
pub async fn session_open(
    bridge: State<'_, Bridge>,
    chat: State<'_, Chat>,
    code: State<'_, Code>,
    window: WebviewWindow,
) -> Result<(), ()> {
    // The page asks for this when the user opens the app, tries again or sends a message.
    fern::transport::clear_stopped();
    let (chat, code) = (chat.shown.clone(), code.inner().clone());
    let mut task = bridge.0.lock().await;
    if let Some(old) = task.take() {
        old.abort();
    }
    *task = Some(tokio::spawn(async move {
        let emit = |frame: &Value| {
            let _ = window.emit(EVENT, frame);
        };
        if let Err(message) = follow(&chat, &code, &emit).await {
            emit(&json!({"type":"trouble","message":message,"offer":[]}));
        }
    }));
    Ok(())
}

/// Returns only when the daemon cannot start or the user stopped it. Every other end of the stream
/// opens a new one.
async fn follow(
    shown: &Mutex<Option<Shown>>,
    code: &Code,
    emit: &(impl Fn(&Value) + Sync),
) -> Result<(), String> {
    let tools = find()?;
    // The daemon looks at these only while the session is empty.
    let mut body = json!({"op":"open","workspace":asked_workspace(),"solo":solo()});
    loop {
        wait_for_service(&tools, &|| emit(&json!({"type":"engine_wait"}))).await?;
        if let Ok(mut frames) = daemon().open(&body).await {
            let mut driver = String::new();
            let mut open = false;
            while let Some(frame) = frames.next().await {
                if let Some(client) = frame["driver"].as_str() {
                    driver = client.into();
                }
                if let Some(next) = Shown::of(&frame) {
                    code.show(&next.run).await;
                    *shown.lock().await = Some(next);
                    open = true;
                    // The user can select another folder before this connects again.
                    body["workspace"] = Value::Null;
                } else if frame["type"] == "route"
                    && let Some(session) = shown.lock().await.as_mut()
                {
                    session.workspace = frame["workspace"].as_str().map(Into::into);
                }
                if let Some((stage, code)) = failure(&frame) {
                    let driver = driver.clone();
                    tokio::spawn(async move {
                        crate::diagnostics::record(&driver, stage, code).await;
                    });
                }
                emit(&frame);
            }
            if open {
                emit(&json!({"type":"offline"}));
            }
        }
        time::sleep(Duration::from_millis(250)).await;
    }
}

/// What the local failure history keeps of an event, which is never its text.
fn failure(frame: &Value) -> Option<(&'static str, &'static str)> {
    match frame["type"].as_str()? {
        "done" if frame["status"] == "failed" => {
            let message = frame["message"].as_str().unwrap_or_default();
            Some(match failure_code(message) {
                (_, "connection_closed") => ("turn", "provider_error"),
                known => known,
            })
        }
        "notice" if frame["approval"] == true => Some(("approval", "unsupported_prompt")),
        _ => None,
    }
}

#[tauri::command]
pub async fn session(window: WebviewWindow, body: Value) -> Result<Value, Value> {
    // The old chat goes to the daemon before the window opens the session, so this can come first.
    if body["op"] == "adopt" {
        fern::transport::clear_stopped();
        let waits = || {
            let _ = window.emit(EVENT, json!({"type":"engine_wait"}));
        };
        let ready = async { wait_for_service(&find()?, &waits).await };
        ready
            .await
            .map_err(|message| json!({"code":"offline","message":message}))?;
    }
    daemon().call(&body).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{chat::CLOSED, code::viewer::view_load};
    use tauri::{Manager, async_runtime::block_on};

    #[test]
    fn the_viewer_opens_files_only_for_the_session_in_the_window() {
        let dir = tempfile::tempdir().unwrap();
        let workspace = dir.path().canonicalize().unwrap();
        std::fs::write(workspace.join("plan.md"), "# Plan").unwrap();
        let app = tauri::test::mock_app();
        app.manage(Chat::default());
        app.manage(Code::default());
        let load = |run: &str, path: &str, view: Option<&str>| {
            let request = json!({"run":run,"path":path,"view":view});
            let request = serde_json::from_value(request).unwrap();
            block_on(view_load(app.state(), app.state(), request))
        };
        assert_eq!(load("r1", "plan.md", None), Err(CLOSED.into()));

        let opened = json!({"type":"session","run":"r1","workspace":workspace});
        *block_on(app.state::<Chat>().shown.lock()) = Shown::of(&opened);
        assert_eq!(load("r2", "plan.md", None), Err(CLOSED.into()));
        assert!(load("r1", "gone.md", None).is_err());
        let page = load("r1", "plan.md", None).unwrap();
        assert_eq!(
            (&page["kind"], &page["agent"]),
            (&json!("markdown"), &json!("lead"))
        );
        let source = load("r1", "plan.md", Some("file")).unwrap();
        assert_eq!(
            (&source["kind"], &source["text"]),
            (&json!("source"), &json!("# Plan"))
        );
    }

    #[test]
    fn the_failure_history_gets_a_code_for_each_failure_and_no_text() {
        let failed = |message: &str| json!({"type":"done","status":"failed","message":message});
        for (frame, code) in [
            (
                failed("Model unavailable"),
                Some(("turn", "provider_error")),
            ),
            (
                failed("Could not start Codex."),
                Some(("launch", "harness_unavailable")),
            ),
            (failed("Codex timed out."), Some(("transport", "timeout"))),
            (json!({"type":"done","status":"interrupted"}), None),
            (
                json!({"type":"notice","approval":true}),
                Some(("approval", "unsupported_prompt")),
            ),
            (json!({"type":"notice"}), None),
            (json!({"type":"item"}), None),
        ] {
            assert_eq!(failure(&frame), code, "{frame}");
        }
    }
}
