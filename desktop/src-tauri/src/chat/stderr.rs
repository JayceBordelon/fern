//! Keep only the end of the lead's stderr, for the local failure message.
use super::{Duration, JoinHandle, Value, activity, time};
use std::sync::{Arc, Mutex};
use tokio::{io::AsyncReadExt, process::Child};

const LIMIT: usize = 4096;

pub(super) struct Stderr {
    tail: Arc<Mutex<Vec<u8>>>,
    task: JoinHandle<()>,
}

impl Stderr {
    pub(super) fn drain(child: &mut Child) -> Self {
        let mut pipe = child.stderr.take().expect("piped lead stderr");
        let tail = Arc::new(Mutex::new(Vec::with_capacity(2 * LIMIT)));
        let data = tail.clone();
        let task = tokio::spawn(async move {
            let mut bytes = [0; LIMIT];
            while let Ok(n) = pipe.read(&mut bytes).await {
                if n == 0 {
                    break;
                }
                let mut tail = data.lock().unwrap();
                tail.extend_from_slice(&bytes[..n]);
                let excess = tail.len().saturating_sub(LIMIT);
                tail.drain(..excess);
            }
        });
        Self { tail, task }
    }

    // Codex keeps running across turns. Never attach an earlier turn's output to a later one.
    pub(super) fn settle(&self, event: &mut Value) {
        if event["type"] == "done" || event["type"] == "error" {
            if event["status"] == "failed" || event["retryable"] == true {
                let message = event["message"].as_str().unwrap_or("Turn failed.");
                event["message"] = self.append(message.to_owned()).into();
            } else {
                self.tail.lock().unwrap().clear();
            }
        }
    }

    fn append(&self, mut message: String) -> String {
        let bytes = std::mem::take(&mut *self.tail.lock().unwrap());
        let tail = activity::redact(&String::from_utf8_lossy(&bytes));
        if !tail.trim().is_empty() {
            message.push('\n');
            message.push_str(tail.trim());
        }
        message
    }

    pub(super) async fn explain(&mut self, child: &mut Child, mut message: String) -> String {
        if let Ok(Some(status)) = child.try_wait() {
            match status.code() {
                Some(code) => message.push_str(&format!(" Lead exit code {code}.")),
                None => message.push_str(&format!(" Lead exited with {status}.")),
            }
        }
        // A descendant may still hold the pipe open after the lead exits.
        let _ = time::timeout(Duration::from_millis(250), &mut self.task).await;
        self.append(message)
    }
}

impl Drop for Stderr {
    fn drop(&mut self) {
        self.task.abort();
    }
}
