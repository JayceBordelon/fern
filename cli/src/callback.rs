//! A pending browser sign-in lives only as long as its waiting HTTP response.
use axum::{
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
type Pending = HashMap<String, (oneshot::Sender<Value>, Arc<()>)>;
#[derive(Default, Clone)]
pub struct Callbacks(Arc<Mutex<Pending>>);
struct Waiting(Callbacks, String, Arc<()>);
impl Drop for Waiting {
    fn drop(&mut self) {
        let mut pending = self.0.0.lock().unwrap();
        if pending
            .get(&self.1)
            .is_some_and(|p| Arc::ptr_eq(&p.1, &self.2))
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
fn page(signed_in: bool) -> Response {
    let mut response = if signed_in {
        Html(include_str!("../assets/signed-in.html")).into_response()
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
            "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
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
        pending.insert(state.clone(), (tx, key.clone()));
        drop(pending);
        let guard = Waiting(self.clone(), state.clone(), key);
        let stream = async_stream::stream! {
            let _guard=guard;
            yield Ok::<_,std::convert::Infallible>("\n".to_owned());
            match tokio::time::timeout(crate::account::SIGN_IN_TIMEOUT,rx).await{
                Ok(Ok(value))=>yield Ok(format!("{value}\n")),
                Ok(Err(_))=>{},
                Err(_)=>yield Ok(format!("{}\n",json!({"error":"timed_out"}))),
            }
        };
        (
            [
                ("content-type", "application/x-ndjson"),
                ("cache-control", "no-store"),
            ],
            Body::from_stream(stream),
        )
            .into_response()
    }
    /// Hands the first answer from Google to the waiting sign-in, once.
    pub fn arrive(&self, params: &Query) -> Response {
        let waiting = params
            .get("state")
            .and_then(|state| self.0.lock().unwrap().remove(state));
        let Some((tx, _)) = waiting else {
            return page(false);
        };
        let Some(code) = params.get("code").filter(|v| !v.is_empty()) else {
            // Supabase adds a code of its own to every refusal but one by the user.
            let cancelled = params.get("error").is_some_and(|e| e == "access_denied")
                && !params.contains_key("error_code");
            let error = if cancelled {
                "access_denied"
            } else {
                "refused"
            };
            let _ = tx.send(json!({"error":error}));
            return page(false);
        };
        page(tx.send(json!({"code":code})).is_ok())
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    async fn body(response: Response) -> String {
        let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
            .await
            .unwrap();
        String::from_utf8(bytes.to_vec()).unwrap()
    }
    #[tokio::test]
    async fn a_waiting_sign_in_gets_the_first_answer_once() {
        let answer = |state: &str, key: &str, value: &str| {
            HashMap::from([("state".into(), state.into()), (key.into(), value.into())])
        };
        for (key, value, status, sent) in [
            ("code", "first", 200, json!({"code":"first"})),
            ("code", "", 400, json!({"error":"refused"})),
            (
                "error",
                "access_denied",
                400,
                json!({"error":"access_denied"}),
            ),
        ] {
            let cb = Callbacks::default();
            let state = "a".repeat(43);
            let params = answer(&state, key, value);
            assert_eq!(cb.arrive(&params).status(), 400, "nobody waits yet");
            let waiting = cb.wait(&params);
            assert_eq!(waiting.status(), 200);
            assert_eq!(cb.wait(&params).status(), 409);
            assert_eq!(
                cb.arrive(&answer(&"b".repeat(43), "code", "x")).status(),
                400
            );
            assert_eq!(cb.arrive(&params).status(), status);
            assert_eq!(cb.arrive(&answer(&state, "code", "second")).status(), 400);
            let line: Value = serde_json::from_str(&body(waiting).await).unwrap();
            assert_eq!(line, sent);
            drop(cb.wait(&params));
            assert_eq!(cb.arrive(&params).status(), 400, "the sign-in has gone");
        }
    }
    #[tokio::test]
    async fn pages_run_nothing_and_are_never_stored() {
        for (signed_in, title) in [(true, "You're signed in"), (false, "Sign-in didn't finish")] {
            let page = page(signed_in);
            assert_eq!(page.headers()["cache-control"], "no-store");
            let policy = page.headers()["content-security-policy"].to_str().unwrap();
            assert!(policy.contains("default-src 'none'"));
            assert!(!policy.contains("script-src") && !policy.contains("http"));
            assert!(body(page).await.contains(title));
        }
    }
}
