//! Keep only the end of the lead's stderr, for the local failure message.
use super::{Duration, GONE, JoinHandle, Value, activity, time};
use crate::harness;
use std::{
    fs::File,
    io::{self, Read},
    os::{fd::AsFd, unix::process::ExitStatusExt},
    sync::{Arc, Mutex},
};
use tokio::{io::Interest, io::unix::AsyncFd, process::Child};

const LIMIT: usize = 4096;

#[derive(Default)]
pub(crate) struct Tail {
    bytes: Vec<u8>,
    partial: bool,
}

impl Tail {
    fn read(&mut self, mut pipe: &File) -> io::Result<usize> {
        let mut bytes = [0; LIMIT];
        let n = pipe.read(&mut bytes)?;
        self.push(&bytes[..n]);
        Ok(n)
    }

    pub(crate) fn push(&mut self, bytes: &[u8]) {
        self.bytes.extend_from_slice(bytes);
        // Keep context for redaction. Never display a line whose beginning was discarded.
        let excess = self.bytes.len().saturating_sub(4 * LIMIT);
        if excess > 0 {
            self.partial = self.bytes[excess - 1] != b'\n';
            self.bytes.drain(..excess);
        }
    }

    /// Everything so far. An escape sequence that is still open goes with what comes next.
    fn cut(&mut self) -> Self {
        let open = activity::open_escape(&String::from_utf8_lossy(&self.bytes)).into();
        std::mem::replace(
            self,
            Self {
                bytes: open,
                partial: false,
            },
        )
    }

    /// What the client wrote, without secrets and terminal codes.
    pub(crate) fn text(&self) -> String {
        let mut bytes = self.bytes.as_slice();
        if self.partial {
            bytes = bytes.splitn(2, |&b| b == b'\n').nth(1).unwrap_or_default();
        }
        activity::redact(&String::from_utf8_lossy(bytes))
    }

    fn append(self, client: &str, message: &str) -> String {
        let mut message = activity::plain_text(message);
        let clean = self.text();
        if super::signed_out(client, &message, &clean) {
            return harness::signed_out(client).to_owned();
        }
        let mut start = clean.len().saturating_sub(LIMIT);
        while !clean.is_char_boundary(start) {
            start += 1;
        }
        let tail = clean[start..].trim();
        if !tail.is_empty() {
            message.push('\n');
            message.push_str(tail);
        }
        super::asks_login(client, &message).unwrap_or(message)
    }
}

pub(super) struct Stderr {
    client: String,
    pipe: Arc<AsyncFd<File>>,
    tail: Arc<Mutex<Tail>>,
    task: JoinHandle<()>,
}

impl Stderr {
    pub(super) fn drain(child: &mut Child, client: &str) -> super::Result<Self> {
        // A duplicate of Tokio's nonblocking pipe lets settle read even before a
        // readiness notification reaches the background task.
        let stderr = child.stderr.take().expect("piped lead stderr");
        let fd = stderr
            .as_fd()
            .try_clone_to_owned()
            .map_err(|_| "Cannot read the Orchestrator's error output.")?;
        drop(stderr);
        // SAFETY: The File owns this descriptor for the lifetime of the registration.
        let pipe = unsafe { AsyncFd::register_with_interest(File::from(fd), Interest::READABLE) }
            .map_err(|_| "Cannot monitor the Orchestrator's error output.")?;
        let pipe = Arc::new(pipe);
        let tail = Arc::new(Mutex::new(Tail::default()));
        let (reader, data) = (pipe.clone(), tail.clone());
        let task = tokio::spawn(async move {
            while let Ok(1..) = reader
                .async_io(Interest::READABLE, |file| data.lock().unwrap().read(file))
                .await
            {}
        });
        Ok(Self {
            client: client.to_owned(),
            pipe,
            tail,
            task,
        })
    }

    // Finish the current drain and collect pending bytes before releasing the turn.
    fn take(&self) -> Tail {
        let mut tail = self.tail.lock().unwrap();
        // Bound a continuously writing process, even if the pipe never becomes empty.
        for _ in 0..256 {
            if !matches!(tail.read(self.pipe.get_ref()), Ok(1..)) {
                break;
            }
        }
        tail.cut()
    }

    pub(super) fn settle(&self, event: &mut Value) {
        if event["type"] == "done" || event["type"] == "error" {
            let tail = self.take();
            if event["status"] == "failed" || event["retryable"] == true {
                let message = event["message"].as_str().unwrap_or("Turn failed.");
                event["message"] = tail.append(&self.client, message).into();
            }
        }
    }

    /// The reason a turn could not go on, with how the client's process ended.
    pub(super) async fn explain(&mut self, child: &mut Child, reason: String) -> String {
        let client = crate::commands::driver_name(&self.client);
        let died = reason == GONE;
        let mut message = match died {
            true => format!("{client} exited without returning a result."),
            false => reason,
        };
        if let Ok(Some(status)) = child.try_wait() {
            match (status.code(), status.signal()) {
                (Some(code @ 1..), _) => message.push_str(&format!(" Exit code {code}.")),
                (_, Some(signal)) => message.push_str(&format!(" Signal {signal}.")),
                _ => {}
            }
        }
        if died {
            message.push_str(" The next message starts a new process.");
        }
        // A descendant may still hold the pipe open after the lead exits.
        let _ = time::timeout(Duration::from_millis(250), &mut self.task).await;
        self.take().append(&self.client, &message)
    }
}

impl Drop for Stderr {
    fn drop(&mut self) {
        self.task.abort();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redaction_precedes_the_tail_cut_even_at_a_secret_boundary() {
        let raw = format!("API_KEY=PRIVATE {}", "🌿".repeat(1022));
        let message = Tail {
            bytes: raw.into_bytes(),
            partial: false,
        }
        .append("codex", "Failed");
        assert!(!message.contains("PRIVATE"));
        assert!(message.ends_with('🌿'));
        assert!(message.len() <= LIMIT + 7);
    }

    #[test]
    fn a_sequence_that_two_turns_share_shows_in_neither() {
        let mut tail = Tail::default();
        for (written, shown) in [
            ("one \x1b[38;5", "one "),
            (";1mtwo\x1b", "two"),
            ("[0m three \x1b]0;ti", " three "),
            ("tle\x07four", "four"),
        ] {
            tail.push(written.as_bytes());
            assert_eq!(tail.cut().text(), shown);
        }
    }
}
