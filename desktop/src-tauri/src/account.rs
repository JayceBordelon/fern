//! Signing in with Google from the window. The library does the work, and nothing of the account
//! reaches the page.
use crate::{chat::wait_for_service, paths::find};
use fern::account::{self, Unfinished};
use serde_json::{Value, json};
use std::sync::Mutex;
use tauri::{State, WebviewWindow};
use tokio::sync::oneshot;

/// Cancels the sign-in that waits for the browser. A new one replaces it, which cancels it too.
#[derive(Default)]
pub struct SignIn(Mutex<Option<oneshot::Sender<()>>>);

/// A session file that cannot be read counts as none, and the next sign-in writes it again.
#[tauri::command]
pub async fn signed_in() -> bool {
    matches!(account::load_session().await, Ok(Some(_)))
}

#[tauri::command]
pub async fn sign_in(state: State<'_, SignIn>, window: WebviewWindow) -> Result<(), Value> {
    let (cancel, cancelled) = oneshot::channel();
    *state.0.lock().unwrap() = Some(cancel);
    let work = async {
        wait_for_service(&find()?, &|| ()).await?;
        let session = account::sign_in(account::open_browser).await;
        session.map_err(|error| match error.downcast_ref::<Unfinished>() {
            Some(reason) => reason.to_string(),
            None => format!("Could not save the sign-in. {error}"),
        })
    };
    let result = tokio::select! {
        result = work => result,
        _ = cancelled => Err(Unfinished::Cancelled.to_string()),
    };
    result.map_err(|message| json!({"message":message}))?;
    // The browser is in front of it.
    let _ = window.set_focus();
    Ok(())
}

#[tauri::command]
pub fn sign_in_cancel(state: State<'_, SignIn>) {
    state.0.lock().unwrap().take();
}
