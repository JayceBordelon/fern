//! Signing in with Google from the window, and out again. The library does the work. Of the account
//! only the email reaches the page.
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

/// Who is signed in, for the window alone. Nothing here logs it.
#[tauri::command]
pub async fn account() -> Option<Value> {
    let session = account::load_session().await.ok().flatten()?;
    Some(json!({"email":session.email}))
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

/// Agents that run finish, and the daemon starts nothing new.
#[tauri::command]
pub async fn sign_out() -> Result<(), Value> {
    let result = account::logout().await;
    result
        .map(|_| ())
        .map_err(|error| json!({"message":format!("Could not sign out. {error}")}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::history::tests::own_process;
    use std::{fs, path::PathBuf};

    fn session() -> PathBuf {
        let dir = fern::config_dir();
        fs::create_dir_all(&dir).unwrap();
        dir.join("session.json")
    }

    #[tokio::test]
    async fn the_window_learns_the_email_and_nothing_else_of_the_account() {
        let test = "account::tests::the_window_learns_the_email_and_nothing_else_of_the_account";
        if own_process(test).is_none() {
            return;
        }
        assert_eq!(account().await, None);
        let saved = json!({"email":"mira@example.com","refresh_token":"secret","checked_ms":0});
        fs::write(session(), saved.to_string()).unwrap();
        assert_eq!(account().await, Some(json!({"email":"mira@example.com"})));
        fs::write(session(), "secret").unwrap();
        assert_eq!(account().await, None);
    }

    #[tokio::test]
    async fn signing_out_ends_the_session_or_says_why_not() {
        let test = "account::tests::signing_out_ends_the_session_or_says_why_not";
        if own_process(test).is_none() {
            return;
        }
        let saved = json!({"email":"mira@example.com","refresh_token":"secret","checked_ms":0});
        fs::write(session(), saved.to_string()).unwrap();
        assert_eq!(sign_out().await, Ok(()));
        assert!(!session().exists());
        // Nobody is signed in, so there is nothing to end.
        assert_eq!(sign_out().await, Ok(()));
        fs::create_dir(session()).unwrap();
        let reason = sign_out().await.unwrap_err();
        let message = reason["message"].as_str().unwrap();
        assert!(message.starts_with("Could not sign out. "), "{message}");
    }
}
