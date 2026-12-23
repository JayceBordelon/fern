//! A pending browser sign-in lives only as long as its waiting HTTP response.
use anyhow::{Result, ensure};
use axum::{
    Json,
    body::Body,
    http::{HeaderValue, StatusCode},
    response::{Html, IntoResponse, Response},
};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};
use tokio::sync::oneshot;

type Query = HashMap<String, String>;
type Pending = HashMap<String, (Option<String>, oneshot::Sender<Value>, Arc<()>)>;
#[derive(Default, Clone)]
pub struct Callbacks(Arc<Mutex<Pending>>);
struct Waiting(Callbacks, String, Arc<()>);
impl Drop for Waiting {
    fn drop(&mut self) {
        let mut pending = self.0.0.lock().unwrap();
        if pending
            .get(&self.1)
            .is_some_and(|p| Arc::ptr_eq(&p.2, &self.2))
        {
            pending.remove(&self.1);
        }
    }
}
fn valid(state: &str) -> bool {
    state.len() == 43
        && state
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
}
/// The consent page, or the error page without a state. `remembered` opens the switch on a choice
/// this machine already holds, so a first sign-in always starts off.
fn page(state: Option<&str>, remembered: bool) -> Response {
    let mut response = if let Some(s) = state {
        Html(
            include_str!("../assets/consent.html")
                .replace("FERN_CALLBACK_STATE", s)
                .replace(
                    "FERN_SHARE_CHECKED",
                    if remembered { "checked" } else { "" },
                ),
        )
        .into_response()
    } else {
        (
            StatusCode::BAD_REQUEST,
            Html(include_str!("../assets/error.html")),
        )
            .into_response()
    };
    for (header, value) in [
        (
            "content-security-policy",
            "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
        ),
        ("cache-control", "no-store"),
        ("x-content-type-options", "nosniff"),
        ("referrer-policy", "no-referrer"),
    ] {
        response
            .headers_mut()
            .insert(header, HeaderValue::from_static(value));
    }
    response
}
impl Callbacks {
    pub fn wait(&self, params: &Query) -> Response {
        let Some(state) = params.get("state").filter(|s| valid(s)) else {
            return StatusCode::BAD_REQUEST.into_response();
        };
        let mut pending = self.0.lock().unwrap();
        if pending.contains_key(state) {
            return StatusCode::CONFLICT.into_response();
        }
        let (tx, rx) = oneshot::channel();
        let key = Arc::new(());
        pending.insert(state.clone(), (None, tx, key.clone()));
        drop(pending);
        let guard = Waiting(self.clone(), state.clone(), key);
        let stream = async_stream::stream! {
            let _guard=guard;
            yield Ok::<_,std::convert::Infallible>("\n".to_owned());
            if let Ok(Ok(value))=tokio::time::timeout(std::time::Duration::from_secs(300),rx).await{
                yield Ok(format!("{value}\n"));
            }
        };
        (
            [
                ("content-type", "application/x-ndjson"),
                ("cache-control", "no-store"),
                (
                    "x-fern-notice",
                    crate::account::NOTICE_VERSION.to_string().as_str(),
                ),
            ],
            Body::from_stream(stream),
        )
            .into_response()
    }
    pub fn arrive(&self, params: &Query, remembered: bool) -> Response {
        let Some(state) = params.get("state") else {
            return page(None, false);
        };
        let mut pending = self.0.lock().unwrap();
        let Some((saved, _, _)) = pending.get_mut(state) else {
            return page(None, false);
        };
        if let Some(code) = params.get("code").filter(|v| !v.is_empty()) {
            if saved.as_ref().is_some_and(|s| s != code) {
                return page(None, false);
            }
            *saved = Some(code.clone());
            drop(pending);
            return page(Some(state), remembered);
        }
        if saved.is_none() {
            let err = params
                .get("error_description")
                .or(params.get("error"))
                .map_or("no code came back", String::as_str);
            if let Some((_, tx, _)) = pending.remove(state) {
                let _ = tx.send(json!({"error":err}));
            }
        }
        page(None, false)
    }
    pub fn consent(&self, body: &[u8]) -> Result<Response> {
        #[derive(serde::Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Consent {
            state: String,
            share_failures: bool,
        }
        ensure!(body.len() <= 1024, "invalid request body");
        let data: Consent = serde_json::from_slice(body)?;
        let mut pending = self.0.lock().unwrap();
        ensure!(
            valid(&data.state)
                && pending
                    .get(&data.state)
                    .is_some_and(|(c, _, _)| c.is_some()),
            "sign-in is no longer waiting"
        );
        let (code, tx, _) = pending.remove(&data.state).unwrap();
        ensure!(
            tx.send(json!({"code":code,"consent":{"share_failures":data.share_failures}}))
                .is_ok(),
            "sign-in closed"
        );
        Ok(Json(json!({"ok":true})).into_response())
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn requires_a_waiter_code_and_explicit_consent() {
        let cb = Callbacks::default();
        let state = "a".repeat(43);
        let mut params = HashMap::from([("state".into(), state.clone())]);
        let body = json!({"state":state,"share_failures":false}).to_string();
        let waiting = cb.wait(&params);
        assert_eq!(waiting.status(), 200);
        assert_eq!(cb.wait(&params).status(), 409);
        assert!(cb.consent(body.as_bytes()).is_err());
        params.insert("code".into(), "first".into());
        assert_eq!(cb.arrive(&params, false).status(), 200);
        params.insert("code".into(), "replace".into());
        assert_eq!(cb.arrive(&params, false).status(), 400);
        assert!(cb.consent(body.as_bytes()).is_ok());
        assert!(cb.consent(body.as_bytes()).is_err());
        let second = cb.wait(&params);
        let line = axum::body::to_bytes(waiting.into_body(), 1024)
            .await
            .unwrap();
        let v: Value = serde_json::from_slice(&line).unwrap();
        assert_eq!(v["code"], "first");
        assert_eq!(v["consent"]["share_failures"], false);
        assert_eq!(cb.wait(&params).status(), 409);
        drop(second);
        assert_eq!(cb.arrive(&params, false).status(), 400)
    }
    async fn body(response: Response) -> String {
        let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
            .await
            .unwrap();
        String::from_utf8(bytes.to_vec()).unwrap()
    }
    #[tokio::test]
    async fn pages_carry_the_state_and_a_strict_policy() {
        let cb = Callbacks::default();
        let state = "b".repeat(43);
        let mut params = HashMap::from([("state".into(), state.clone())]);
        let _waiting = cb.wait(&params);
        params.insert("code".into(), "first".into());
        let consent = cb.arrive(&params, false);
        assert_eq!(consent.status(), 200);
        let policy = consent.headers()["content-security-policy"]
            .to_str()
            .unwrap();
        assert!(policy.contains("default-src 'none'") && policy.contains("img-src 'none'"));
        assert!(policy.contains("connect-src 'self'") && !policy.contains("http"));
        let html = body(consent).await;
        assert!(html.contains(&format!("data-state=\"{state}\"")));
        assert!(!html.contains("FERN_CALLBACK_STATE"));
        let stale = cb.arrive(&HashMap::from([("state".into(), "c".repeat(43))]), false);
        assert_eq!(stale.status(), 400);
        assert_eq!(stale.headers()["cache-control"], "no-store");
        let html = body(stale).await;
        assert!(html.contains("Sign-in didn't finish") && !html.contains("data-state"));
    }
    #[tokio::test]
    async fn the_switch_opens_as_the_saved_choice_and_never_otherwise_on() {
        let cb = Callbacks::default();
        for (remembered, state) in [(false, "d".repeat(43)), (true, "e".repeat(43))] {
            let mut params = HashMap::from([("state".into(), state)]);
            let _waiting = cb.wait(&params);
            params.insert("code".into(), "first".into());
            let html = body(cb.arrive(&params, remembered)).await;
            assert!(!html.contains("FERN_SHARE_CHECKED"));
            let switch = html
                .split('<')
                .find(|tag| tag.starts_with("input") && tag.contains("name=\"share_failures\""))
                .unwrap();
            assert_eq!(switch.contains("checked"), remembered, "{switch}");
        }
    }
}
