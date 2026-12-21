use futures_util::TryStreamExt;
use reqwest::{Client, StatusCode, redirect};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{env, ffi::OsString, io, time::Duration};
use tokio::{sync::Mutex, task::JoinHandle, time};
use tokio_util::{
    codec::{FramedRead, LinesCodec},
    io::StreamReader,
};

const DAEMON: &str = "http://127.0.0.1:4319";
const TIMEOUT: Duration = Duration::from_secs(5);
const MAX_ROW: usize = 8 * 1024 * 1024;

#[derive(Deserialize, Serialize)]
struct Run {
    run: String,
    model: Option<String>,
    harness: Option<String>,
    status: String,
}

#[derive(Deserialize, Serialize)]
struct Worker {
    run: String,
    id: String,
    #[serde(skip_serializing)]
    status: String,
}

#[derive(Deserialize, Serialize)]
pub struct Runs {
    #[serde(default)]
    workers: Vec<Worker>,
    runs: Vec<Run>,
    #[serde(skip_deserializing, skip_serializing_if = "Option::is_none")]
    preferred: Option<String>,
}

fn valid_run(run: &str) -> bool {
    run.len() <= 128
        && run
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphanumeric)
        && run
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
}

pub(crate) fn attachment(
    args: impl Iterator<Item = OsString>,
    fallback: Option<OsString>,
) -> Option<String> {
    args.skip_while(|arg| arg != "--attach")
        .nth(1)
        .or(fallback)
        .and_then(|id| id.into_string().ok())
        .filter(|id| valid_run(id))
}

impl Runs {
    fn select(mut self, args: impl Iterator<Item = OsString>, fallback: Option<OsString>) -> Self {
        self.workers
            .retain(|w| w.status == "working" && valid_run(&w.run) && valid_run(&w.id));
        self.runs.retain(|r| valid_run(&r.run));
        self.preferred = attachment(args, fallback);
        self
    }
}

pub struct Garden {
    http: Client,
    stream: Mutex<Option<JoinHandle<()>>>,
}

impl Garden {
    pub fn new() -> Self {
        let http = Client::builder()
            .no_proxy()
            .redirect(redirect::Policy::none())
            .build()
            .expect("failed to create Garden client");
        Self {
            http,
            stream: Mutex::new(None),
        }
    }

    pub async fn list_runs(&self) -> Result<Runs, &'static str> {
        let response = self
            .http
            .get(format!("{DAEMON}/status"))
            .timeout(TIMEOUT)
            .send()
            .await
            .map_err(|_| "Cannot reach Fern")?;
        if response.status() != StatusCode::OK {
            return Err("Fern status unavailable");
        }
        let status: Runs = response.json().await.map_err(|_| "Invalid Fern status")?;
        Ok(status.select(env::args_os().skip(1), env::var_os("FERN_RUN")))
    }

    pub async fn follow(
        &self,
        run: String,
        emit: impl Fn(&str, Value) + Send + Sync + 'static,
    ) -> Result<(), &'static str> {
        if !valid_run(&run) {
            return Err("Invalid run ID");
        }
        let http = self.http.clone();
        self.replace_stream(async move {
            let url = format!("{DAEMON}/stream?run={run}&after=0&snapshot=1");
            loop {
                snapshot(&run, http.get(&url).send(), &emit).await;
                time::sleep(Duration::from_secs(2)).await;
            }
        })
        .await;
        Ok(())
    }

    pub async fn detach(&self) {
        if let Some(previous) = self.stream.lock().await.take() {
            previous.abort();
            let _ = previous.await;
        }
    }

    async fn replace_stream(&self, next: impl Future<Output = ()> + Send + 'static) {
        // Wait for the last emission and drop the socket before starting a new snapshot.
        let mut stream = self.stream.lock().await;
        if let Some(previous) = stream.take() {
            previous.abort();
            let _ = previous.await;
        }
        *stream = Some(tokio::spawn(next));
    }
}

async fn snapshot(
    run: &str,
    request: impl Future<Output = reqwest::Result<reqwest::Response>>,
    emit: impl Fn(&str, Value),
) {
    let connection = |status: &str| emit("garden-connection", json!({"run":run,"status":status}));
    connection("connecting");
    // Only time out the handshake. A healthy idle run can be silent indefinitely.
    if let Ok(Ok(response)) = time::timeout(TIMEOUT, request).await
        && response.status() == StatusCode::OK
    {
        let bytes = response.bytes_stream().map_err(io::Error::other);
        #[cfg(feature = "preview-ledger")]
        let mut prices = crate::prices::Prices::default();
        let mut lines = FramedRead::new(
            StreamReader::new(bytes),
            LinesCodec::new_with_max_length(MAX_ROW),
        );
        // Only older daemons lack the explicit snapshot boundary.
        let mut marked = false;
        let mut catching_up = true;
        let deadline = time::Instant::now() + Duration::from_secs(2);
        loop {
            let line = if catching_up && !marked {
                let until = deadline.min(time::Instant::now() + Duration::from_millis(80));
                match time::timeout_at(until, lines.try_next()).await {
                    Ok(line) if time::Instant::now() < deadline => line,
                    result => {
                        connection("live");
                        catching_up = false;
                        match result {
                            Ok(line) => line,
                            Err(_) => continue,
                        }
                    }
                }
            } else {
                lines.try_next().await
            };
            let Ok(Some(line)) = line else { break };
            if line == r#"{"snapshot":"begin"}"# {
                marked = true;
                continue;
            }
            if marked && catching_up && line == r#"{"snapshot":"end"}"# {
                connection("live");
                catching_up = false;
                continue;
            }
            if let Some(row) = parse_row(&line, run) {
                #[cfg(feature = "preview-ledger")]
                let row = {
                    let mut row = row;
                    prices.annotate(run, &mut row).await;
                    row
                };
                emit("garden-row", row);
            }
        }
    }
    connection("disconnected");
}

fn parse_row(line: &str, run: &str) -> Option<Value> {
    let mut row: Value = serde_json::from_str(line).ok()?;
    if let Some(event) = row.get_mut("event").and_then(Value::as_object_mut) {
        if !matches!(
            event.get("kind")?.as_str()?,
            "agent_start" | "agent_end" | "usage"
        ) || event.get("agent_id")? == "main"
        {
            return None;
        }
        event.retain(|field, _| {
            matches!(
                field.as_str(),
                "run_id" | "agent_id" | "kind" | "ok" | "seq" | "ts_ms" | "estimated_usd"
            )
        });
    }
    let items = row.as_object()?;
    (items.len() == 1 && items.values().next()?["run_id"] == run).then_some(row)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{cell::RefCell, future, sync::Arc};
    use tauri::async_runtime::block_on;

    #[test]
    fn chat_attachment_is_a_plain_validated_string() {
        use std::os::unix::ffi::OsStringExt;
        let arg = |id: OsString| attachment(["--attach".into(), id].into_iter(), None);
        assert_eq!(json!(arg("run-7".into())), "run-7");
        assert!(arg("a/b".into()).is_none());
        assert!(arg(OsString::from_vec(vec![255])).is_none());
    }

    #[test]
    fn only_runs_and_local_preference_reach_the_ui() {
        let run = json!({"run":"r1","model":null,"harness":"codex","status":"active"});
        let status = || {
            serde_json::from_value::<Runs>(json!({
                "runs":[run, {"run":"r&after=9","status":"idle"}],
                "workers":[{"run":"r1","id":"w1","status":"working","pid":3},
                               {"run":"r1","id":"w2","status":"idle"}], "preferred":"remote"
            }))
            .unwrap()
        };
        let args = ["--attach", "run-2"].into_iter().map(OsString::from);
        let selected = status().select(args, Some("r1".into()));
        assert_eq!(
            serde_json::to_value(selected).unwrap(),
            json!({"runs":[run],"workers":[{"run":"r1","id":"w1"}],"preferred":"run-2"})
        );
        let env = status().select(std::iter::empty(), Some("r1".into()));
        assert_eq!(env.preferred.as_deref(), Some("r1"));
    }

    #[test]
    fn invalid_ids_leave_the_current_stream_alone_and_switching_drops_it() {
        block_on(async {
            let garden = Garden::new();
            let active = Arc::new(());
            let old = Arc::downgrade(&active);
            garden
                .replace_stream(async move {
                    let _held = active;
                    future::pending().await
                })
                .await;
            for id in ["", "a/b", "r&after=1", "--attach", "r\n", &"a".repeat(129)] {
                assert!(garden.follow(id.into(), |_, _| {}).await.is_err());
            }
            assert!(old.upgrade().is_some());
            garden.replace_stream(async {}).await;
            assert!(old.upgrade().is_none());
        });
    }

    #[test]
    fn filter_irrelevant_activity_and_counts() {
        let usage = json!({"event":{"agent_id":"w1","run_id":"r","kind":"usage","tok_in":42,"tok_out":1,"estimated_usd":0.5}});
        assert_eq!(
            parse_row(&usage.to_string(), "r"),
            Some(
                json!({"event":{"agent_id":"w1","run_id":"r","kind":"usage","estimated_usd":0.5}})
            )
        );
        for kind in ["tool_start", "message", "tool_end"] {
            assert!(
                parse_row(
                    &json!({"event":{"agent_id":"w1","run_id":"r","kind":kind}}).to_string(),
                    "r"
                )
                .is_none()
            );
        }
    }

    #[test]
    fn snapshot_only_goes_live_after_replay() {
        let body = reqwest::Body::from(concat!(
            "{\"snapshot\":\"begin\"}\n",
            "{\"agent\":{\"run_id\":\"r\"}}\n",
            "{\"snapshot\":\"end\"}\n"
        ));
        let events = RefCell::new(Vec::new());
        block_on(snapshot(
            "r",
            future::ready(Ok(tauri::http::Response::new(body).into())),
            |name, data| {
                events
                    .borrow_mut()
                    .push(data["status"].as_str().unwrap_or(name).to_owned());
            },
        ));
        assert_eq!(
            events.into_inner(),
            ["connecting", "garden-row", "live", "disconnected"]
        );
    }
    #[test]
    fn snapshot_preserves_split_rows_and_excludes_other_runs() {
        let chunks = [
            "\ninvalid\n{\"event\":{\"run_id\":\"other\"}}\n{\"agent\":",
            "{\"run_id\":\"r1\",\"title\":\"One\"}}\r\n{\"speech\":{\"run_id\":\"r1\"}}",
        ];
        let body =
            reqwest::Body::wrap_stream(futures_util::stream::iter(chunks.map(Ok::<_, io::Error>)));
        let response = tauri::http::Response::new(body);
        let events = RefCell::new(Vec::new());
        block_on(snapshot(
            "r1",
            future::ready(Ok(response.into())),
            |name, data| {
                events.borrow_mut().push(json!([name, data]));
            },
        ));
        assert_eq!(
            Value::Array(events.into_inner()),
            json!([
                ["garden-connection", {"run":"r1","status":"connecting"}],
                ["garden-row", {"agent":{"run_id":"r1","title":"One"}}],
                ["garden-row", {"speech":{"run_id":"r1"}}],
                ["garden-connection", {"run":"r1","status":"disconnected"}]
            ])
        );
    }
}
