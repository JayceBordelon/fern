//! `!cmd`: a shell command that the user types into the chat. It runs with all rights of the user, so
//! `local.rs` takes one only from the window of the app. Nothing else in the daemon reads a `!`.
use super::*;
use crate::process::{end_session, identity, still};
use std::{ffi::OsStr, os::fd::OwnedFd, os::unix::process::ExitStatusExt, process::Stdio};
use tokio::{
    fs::File,
    io::{AsyncReadExt, AsyncWriteExt},
    net::unix::pipe,
    process::Child,
};
use tokio_util::sync::CancellationToken;

/// How many characters of the output the chat and the Orchestrator get. The rest is in a file.
const LIMIT: usize = 30_000;
/// How much of a long command its result repeats.
const NAMED: usize = 2_000;
/// The windows hear of new output at most this often.
const PACE: Duration = Duration::from_millis(50);
/// Commands at the same time.
const RUNNING: usize = 8;
/// What the user's shell prints before the command runs, such as a greeting, up to this size.
const GREETING: usize = 64 * 1024;
/// The daemon waits this long for its commands when it stops.
const LAST: Duration = Duration::from_secs(5);

pub(super) struct Running {
    seq: i64,
    row: Value,
    output: Output,
    file: PathBuf,
    stop: CancellationToken,
    /// Why it ends, if it does not end by itself.
    why: Option<&'static str>,
}

/// The folder with the long outputs of each session.
fn folder() -> PathBuf {
    crate::state_dir().join("commands")
}

/// Removes the outputs of sessions that are no longer stored.
pub(crate) async fn sweep(app: &Daemon) -> anyhow::Result<()> {
    let mut entries = match tokio::fs::read_dir(folder()).await {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        entries => entries?,
    };
    let runs = app.store.session_runs().await?;
    while let Some(entry) = entries.next_entry().await? {
        if !runs.iter().any(|run| entry.file_name() == OsStr::new(run)) {
            tokio::fs::remove_dir_all(entry.path()).await?;
        }
    }
    Ok(())
}

impl Hub {
    pub(super) async fn command(&mut self, body: &Value) -> Answer {
        let (id, typed) = (text(&body["id"]), text(&body["text"]));
        let line = typed.strip_prefix('!').unwrap_or_default().trim();
        if line.is_empty() {
            return Err(fault("invalid", "Type a shell command after the !."));
        }
        // The app repeats a request without an answer. The command still runs once.
        let known = self.app.store.session_has(&self.session.run, &id).await;
        if known.map_err(unsaved)? {
            return Ok(json!({}));
        }
        self.check(&id, line, &[])?;
        if self.commands.len() >= RUNNING {
            let message = format!("{RUNNING} commands already run. Stop one first.");
            return Err(fault("full", message));
        }
        self.measure().await?;
        // It is on disk before it starts, so no daemon can start it a second time.
        let seq = self.seq + 1;
        let mut row = json!({"type":"command","id":id,"at_ms":now_ms(),"command":line,
            "status":"running","output":"","untold":true});
        self.unsaved.insert(seq, row.clone());
        if let Err(error) = self.write(Change::default()).await {
            self.unsaved.remove(&seq);
            return Err(unsaved(error));
        }
        (self.seq, self.empty, self.asleep) = (seq, false, false);

        let mark = uuid::Uuid::new_v4().simple().to_string();
        let shell = shell();
        let root = self.session.workspace.clone().unwrap_or_default();
        let (child, pipe) = match launch(&shell, line, &root, &mark) {
            Ok(started) => started,
            Err(error) => {
                row["status"] = "failed".into();
                row["reason"] = format!("Could not start {}: {error}", shell.display()).into();
                row.as_object_mut().unwrap().remove("untold");
                self.put(seq, row);
                self.save().await;
                return Ok(json!({}));
            }
        };
        row["process"] = json!(child.id().and_then(|pid| identity(pid as i32)));
        self.put(seq, row.clone());
        self.save().await;
        let file = folder().join(&self.session.run).join(format!("{seq}.log"));
        let stop = CancellationToken::new();
        let (events, run) = (self.events.clone(), self.session.run.clone());
        let emit = {
            let id = id.clone();
            move |mut event: Value| {
                (event["run"], event["id"]) = (run.clone().into(), id.clone().into());
                let _ = events.send((HELDOUT, event));
            }
        };
        tokio::spawn(attend(
            child,
            pipe,
            file.clone(),
            Printed::after(mark),
            stop.clone(),
            emit,
        ));
        let running = Running {
            seq,
            row,
            output: Output::default(),
            file,
            stop,
            why: None,
        };
        self.commands.insert(id, running);
        self.count();
        Ok(json!({}))
    }

    /// Stops one command, or all of them, with every process they started.
    pub(super) fn stop_command(&mut self, body: &Value) -> Answer {
        match self.halt_commands(body["id"].as_str(), "stopped") {
            0 => Err(fault("gone", "The command has ended.")),
            _ => Ok(json!({})),
        }
    }

    fn halt_commands(&mut self, id: Option<&str>, why: &'static str) -> usize {
        let mut shown = Vec::new();
        for (key, command) in &mut self.commands {
            if id.is_none_or(|id| id == key) && command.why.is_none() {
                command.why = Some(why);
                command.row["status"] = "stopping".into();
                command.stop.cancel();
                shown.push((command.seq, command.row.clone()));
            }
        }
        let count = shown.len();
        for (seq, row) in shown {
            self.put(seq, row);
        }
        self.count();
        count
    }

    /// Tells the windows how many commands Escape can stop. Their rows can be on a page that a window
    /// has not loaded.
    fn count(&mut self) {
        let running = self.commands.values().filter(|c| c.why.is_none()).count();
        self.set("commands", json!({"type":"commands","running":running}));
        if running == 0 {
            self.drop_present(&["commands"]);
        }
    }

    /// The daemon stops, and its commands with it.
    pub(super) async fn end_commands(&mut self, heard: &mut mpsc::UnboundedReceiver<(u64, Value)>) {
        self.halt_commands(None, "interrupted");
        let ended = async {
            while !self.commands.is_empty()
                && let Some((number, event)) = heard.recv().await
            {
                if number == HELDOUT {
                    self.ran(event).await;
                }
            }
        };
        let _ = time::timeout(LAST, ended).await;
        self.save().await;
    }

    /// What a running command reports.
    pub(super) async fn ran(&mut self, event: Value) {
        let id = text(&event["id"]);
        let Some(command) = self.commands.get_mut(&id) else {
            return;
        };
        if event["type"] == "output" {
            let added = event["text"].as_str().unwrap_or_default();
            command
                .output
                .add(added, event["cut"].as_u64().unwrap_or(0));
            command.row["output"] = command.output.text.clone().into();
            let cut = command.output.cut;
            if cut > 0 {
                command.row["cut"] = cut.into();
                command.row["file"] = json!(command.file);
            }
            self.unsaved.insert(command.seq, command.row.clone());
            let event =
                json!({"type":"output","id":id,"text":added,"cut":cut,"file":command.row["file"]});
            self.tell(event);
            return;
        }
        let Some(Running {
            seq, mut row, why, ..
        }) = self.commands.remove(&id)
        else {
            return;
        };
        self.count();
        row["status"] = why.unwrap_or("ended").into();
        for key in ["code", "reason"] {
            if why.is_none() && !event[key].is_null() {
                row[key] = event[key].clone();
            }
        }
        if event["kept"] != true && !row["file"].is_null() {
            row["file"] = Value::Null;
        }
        self.put(seq, row.clone());
        self.save().await;
        if why.is_none() {
            self.hand_in(seq, &row).await;
        }
    }

    /// The Orchestrator answers a command that ended by itself, as soon as it is free.
    async fn hand_in(&mut self, seq: i64, row: &Value) {
        let message = Waiting {
            id: uuid::Uuid::new_v4().to_string(),
            position: self.waiting.last().map_or(0, |m| m.position + 1),
            at_ms: now_ms(),
            text: format!("!{}", text(&row["command"])),
            wire: Some(result(row)),
            images: Vec::new(),
            sent: false,
            paused: None,
            offered: false,
            command: Some(seq),
            corrects: None,
            parts: Vec::new(),
            replies: Vec::new(),
            results: Vec::new(),
        };
        if let Err(fault) = self.store(vec![message.clone()]).await {
            self.tell(json!({"type":"notice","message":fault.message}));
        }
        self.waiting.push(message);
    }

    /// The results that no message carried yet, for the user's next one. What does not fit beside
    /// `size` bytes goes with a later message.
    pub(super) async fn results(&self, mut size: usize) -> Result<(String, Vec<i64>), Fault> {
        let untold = self.app.store.session_commands(&self.session.run).await;
        let (mut all, mut told) = (String::new(), Vec::new());
        for (seq, row) in untold.map_err(unsaved)? {
            let runs = self.commands.values().any(|command| command.seq == seq);
            if runs || self.waiting.iter().any(|m| m.command == Some(seq)) {
                continue;
            }
            let part = result(&row) + "\n\n";
            size += part.len();
            if size > lead::LIMIT {
                break;
            }
            all += &part;
            told.push(seq);
        }
        Ok((all, told))
    }

    /// Nobody has to pass these results on any more.
    pub(super) async fn told(&mut self, commands: Vec<i64>) {
        for seq in &commands {
            if let Some(row) = self.unsaved.get_mut(seq) {
                row["untold"] = false.into();
            }
        }
        let run = &self.session.run;
        if let Err(error) = self.app.store.session_told(run, commands).await {
            eprintln!("heldout: could not mark the result of a command as read: {error:#}");
        }
    }

    /// A command that ran when the last daemon ended is over and never starts again.
    pub(super) async fn recall_commands(&mut self) {
        let untold = self.app.store.session_commands(&self.session.run).await;
        let untold = untold.unwrap_or_else(|error| {
            eprintln!("heldout: could not read the commands of the session: {error:#}");
            Vec::new()
        });
        for (seq, mut row) in untold {
            if !matches!(row["status"].as_str(), Some("running" | "stopping")) {
                continue;
            }
            if let Some(leader) = still(&row["process"]) {
                end_session(leader, None).await;
            }
            row["status"] = "interrupted".into();
            if row["file"].is_null() {
                let file = folder().join(&self.session.run).join(format!("{seq}.log"));
                let _ = tokio::fs::remove_file(file).await;
            }
            self.put(seq, row);
        }
    }
}

/// What the Orchestrator reads about a command that is over.
fn result(row: &Value) -> String {
    let command = text(&row["command"]);
    let mut named: String = command.chars().take(NAMED).collect();
    if named.len() < command.len() {
        named += "…";
    }
    let mut end = match row["status"].as_str() {
        Some("stopped") => "The user stopped it.".to_owned(),
        Some("interrupted") => "It was cut off when the Heldout daemon stopped.".to_owned(),
        _ => format!("Exit code: {}", row["code"]),
    };
    if let Some(reason) = row["reason"].as_str() {
        end += &format!("\n{reason}");
    }
    let output = text(&row["output"]);
    let output = output.trim_matches('\n');
    let note = match (row["cut"].as_u64(), row["file"].as_str()) {
        (None, _) => "Output:".to_owned(),
        (Some(cut), Some(file)) => format!(
            "The end of its output. The first {cut} characters are left out here. All of it is in {file}."
        ),
        (Some(cut), None) => format!(
            "The end of its output. The first {cut} characters are left out, and Heldout could not keep them."
        ),
    };
    let note = if output.is_empty() {
        "It printed nothing.".into()
    } else {
        note
    };
    let body = crate::prompts::fill(
        include_str!("../../../prompts/command-result.txt"),
        &[
            ("HELDOUT_COMMAND", &named),
            ("HELDOUT_END", &end),
            ("HELDOUT_OUTPUT_NOTE", &note),
            ("HELDOUT_OUTPUT", output),
        ],
    );
    format!(
        "<heldout source=\"command\">\n{}\n</heldout>",
        body.trim_end()
    )
}

// ---- the process

fn shell() -> PathBuf {
    let own = std::env::var_os("SHELL").map(PathBuf::from);
    let usual = ["/bin/zsh", "/bin/bash", "/bin/sh"].map(PathBuf::from);
    let mut shells = own.into_iter().chain(usual);
    let found = shells.find(|path| path.is_absolute() && path.is_file());
    found.unwrap_or("/bin/sh".into())
}

/// Starts the user's shell like their terminal does, so it reads the same files and finds the same
/// programs. Terminals on a Mac open login shells. It leads a session of its own, which has no
/// terminal, and stdout and stderr are one pipe, so their order stays.
fn launch(
    shell: &Path,
    line: &str,
    root: &Path,
    mark: &str,
) -> std::io::Result<(Child, pipe::Receiver)> {
    let flags: &[&str] = match shell.file_name().and_then(OsStr::to_str) {
        // They read their files anyway, and take no other flag beside this one.
        Some("csh" | "tcsh") => &["-c"],
        _ if cfg!(target_os = "macos") => &["-l", "-i", "-c"],
        _ => &["-i", "-c"],
    };
    // After Ctrl+C or a mistake in the command, dash goes back to its prompt while it is interactive.
    // Here it has read its files already. On many Linux systems `sh` is a link to it.
    let dash = shell.canonicalize().is_ok_and(|p| p.ends_with("dash"));
    let first = if dash { "set +i; " } else { "" };
    let (reader, writer) = std::io::pipe()?;
    let mut command = tokio::process::Command::new(shell);
    command
        .args(flags)
        // What comes before the mark is from the files of the shell.
        .arg(format!("{first}echo; echo {mark}\n{line}"))
        .current_dir(root)
        .env("PWD", root)
        .env_remove("OLDPWD")
        // Some of those files stop early for a terminal that can do nothing.
        .env("TERM", "xterm-256color")
        .stdin(Stdio::null())
        .stdout(writer.try_clone()?)
        .stderr(writer);
    // SAFETY: setsid is async-signal-safe and runs in the new child just before exec.
    unsafe {
        command.pre_exec(|| match libc::setsid() {
            -1 => Err(std::io::Error::last_os_error()),
            _ => Ok(()),
        });
    }
    let child = command.spawn()?;
    Ok((child, pipe::Receiver::from_owned_fd(OwnedFd::from(reader))?))
}

/// Reads what a command prints until it is over: its shell has ended, and so has everything that could
/// still print. A slow disk slows the command down, and nothing piles up in memory.
async fn attend(
    mut child: Child,
    mut pipe: pipe::Receiver,
    path: PathBuf,
    mut printed: Printed,
    stop: CancellationToken,
    emit: impl Fn(Value),
) {
    let leader = child.id().unwrap_or_default() as i32;
    let mut file = create(&path).await;
    let mut buffer = vec![0; 64 * 1024];
    let mut next = time::Instant::now();
    let mut keep = async |printed: &mut Printed, raw: &[u8]| {
        let raw = printed.read(raw);
        if let Some(open) = &mut file
            && open.write_all(&raw).await.is_err()
        {
            file = None;
        }
    };
    let silent = {
        let mut over = std::pin::pin!(async {
            stop.cancelled().await;
            end_session(leader, Some(&mut child)).await;
        });
        let mut open = true;
        // A command that is told to stop can still say something, until it is gone.
        while open {
            tokio::select! {
                biased;
                _ = &mut over => open = false,
                _ = time::sleep_until(next), if !printed.new.text.is_empty() => {
                    emit(printed.take());
                    next = time::Instant::now() + PACE;
                }
                read = pipe.read(&mut buffer) => match read {
                    Ok(0) | Err(_) => break,
                    Ok(n) => keep(&mut printed, &buffer[..n]).await,
                }
            }
        }
        if !open && let Ok(n) = pipe.try_read(&mut buffer) {
            keep(&mut printed, &buffer[..n]).await;
        }
        open
    };
    // It can close its output and go on.
    let status = tokio::select! {
        biased;
        _ = stop.cancelled() => None,
        status = child.wait(), if silent => status.ok(),
    };
    if silent && stop.is_cancelled() {
        end_session(leader, Some(&mut child)).await;
    }
    let reached = printed.head.is_none();
    if !reached {
        let greeting = printed.finish();
        keep(&mut printed, &greeting).await;
    }
    if !printed.new.text.is_empty() {
        emit(printed.take());
    }
    let mut kept = printed.count > LIMIT;
    if let Some(open) = &mut file {
        kept &= open.flush().await.is_ok();
    }
    kept &= file.is_some();
    if !kept {
        let _ = tokio::fs::remove_file(&path).await;
    }
    let code = status.and_then(|s| s.code().or(s.signal().map(|n| 128 + n)));
    let reason = (!reached).then_some("The shell ended before it reached the command.");
    emit(json!({"type":"exit","code":code,"kept":kept,"reason":reason}));
}

async fn create(path: &Path) -> Option<File> {
    let created = async {
        let mut folder = tokio::fs::DirBuilder::new();
        folder.recursive(true).mode(0o700);
        folder.create(path.parent().unwrap_or(path)).await?;
        let mut options = File::options();
        options.write(true).create(true).truncate(true).mode(0o600);
        options.open(path).await
    };
    let created: std::io::Result<File> = created.await;
    if let Err(error) = &created {
        eprintln!("heldout: could not keep the output of a command: {error}");
    }
    created.ok()
}

// ---- the output

/// The end of an output, and how many characters came before it.
#[derive(Default)]
struct Output {
    text: String,
    length: usize,
    cut: u64,
}

impl Output {
    fn add(&mut self, text: &str, cut: u64) {
        self.cut += cut;
        self.text += text;
        self.length += text.chars().count();
        if let Some(over) = self.length.checked_sub(LIMIT).filter(|&n| n > 0) {
            let at = self.text.char_indices().nth(over).map_or(0, |(at, _)| at);
            self.text.drain(..at);
            self.length = LIMIT;
            self.cut += over as u64;
        }
    }
}

/// What a command prints, on its way from the pipe to the windows.
struct Printed {
    /// The mark that the shell prints right before the command, and everything until then.
    head: Option<(Vec<u8>, Vec<u8>)>,
    terminal: Terminal,
    /// What the windows do not have yet.
    new: Output,
    count: usize,
}

impl Printed {
    fn after(mark: String) -> Self {
        Self {
            head: Some((format!("\n{mark}\n").into_bytes(), Vec::new())),
            terminal: Terminal::default(),
            new: Output::default(),
            count: 0,
        }
    }

    /// Returns the bytes that are from the command itself.
    fn read(&mut self, raw: &[u8]) -> Vec<u8> {
        let mut raw = raw.to_vec();
        if let Some((mark, seen)) = &mut self.head {
            seen.append(&mut raw);
            let Some(at) = seen.windows(mark.len()).position(|part| part == mark) else {
                let over = seen.len().saturating_sub(GREETING);
                seen.drain(..over);
                return raw;
            };
            raw = seen.split_off(at + mark.len());
            self.head = None;
        }
        let text = self.terminal.read(&raw);
        self.count += text.chars().count();
        self.new.add(&text, 0);
        raw
    }

    /// The command never ran. What the shell said until then can tell why.
    fn finish(&mut self) -> Vec<u8> {
        self.head.take().map(|(_, seen)| seen).unwrap_or_default()
    }

    fn take(&mut self) -> Value {
        let Output { text, cut, .. } = std::mem::take(&mut self.new);
        json!({"type":"output","text":text,"cut":cut})
    }
}

/// Turns what a program prints for a terminal into plain text. Characters and codes can arrive in parts.
#[derive(Default)]
struct Terminal {
    /// The first bytes of a character.
    rest: Vec<u8>,
    code: Code,
    /// The last character was a carriage return.
    returned: bool,
}

/// Where in a control code the next character is.
#[derive(Clone, Copy, Default, PartialEq)]
enum Code {
    #[default]
    None,
    Escape,
    /// Colors and cursor moves, up to a letter.
    Sequence,
    /// A title or a link, up to its own end.
    Text,
}

impl Terminal {
    fn read(&mut self, raw: &[u8]) -> String {
        let mut bytes = std::mem::take(&mut self.rest);
        bytes.extend(raw);
        let mut out = String::with_capacity(bytes.len());
        let mut chunks = bytes.utf8_chunks().peekable();
        while let Some(chunk) = chunks.next() {
            for c in chunk.valid().chars() {
                self.put(c, &mut out);
            }
            let bad = chunk.invalid();
            // Only a character that is cut off can go on in the next part.
            let open = std::str::from_utf8(bad).is_err_and(|e| e.error_len().is_none());
            if open && chunks.peek().is_none() {
                self.rest = bad.to_vec();
            } else if !bad.is_empty() {
                self.put(char::REPLACEMENT_CHARACTER, &mut out);
            }
        }
        out
    }

    fn put(&mut self, c: char, out: &mut String) {
        let returned = std::mem::replace(&mut self.returned, c == '\r');
        self.code = match (self.code, c) {
            (_, '\x1b') => Code::Escape,
            (Code::Escape, '[') | (Code::None, '\u{9b}') => Code::Sequence,
            (Code::Escape, ']' | 'P' | 'X' | '^' | '_') => Code::Text,
            (Code::Escape, ' '..='/') => Code::Escape,
            (Code::Sequence, ' '..='?') => Code::Sequence,
            (Code::Escape | Code::Sequence, ' '..='~') => Code::None,
            // No title goes over a line, so one without an end hides nothing more.
            (Code::Text, c) if !matches!(c, '\x07' | '\u{9c}' | '\n') => Code::Text,
            (_, '\n') => {
                if !returned {
                    out.push('\n');
                }
                Code::None
            }
            // A progress bar draws over its line. Here each state gets one of its own.
            (_, '\r') => {
                out.push('\n');
                Code::None
            }
            // `man` prints bold text as a letter, a step back and the letter again.
            (_, '\x08') => {
                if !out.ends_with('\n') {
                    out.pop();
                }
                Code::None
            }
            (Code::Text, _) => Code::None,
            (_, c) => {
                if c == '\t' || !c.is_control() {
                    out.push(c);
                }
                Code::None
            }
        };
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn output_is_plain_text_however_it_arrives() {
        let cases: [(&[u8], &str); 11] = [
            (b"\x1b[1;32mok\x1b[0m done", "ok done"),
            (
                b"\x1b]8;;https://a.example\x1b\\here\x1b]8;;\x1b\\.",
                "here.",
            ),
            (b"\x1b]0;title\x07text", "text"),
            // Without an end it hides no more than its line.
            (b"\x1b]0;title\nnext", "\nnext"),
            (b"\x1b(B\x1b[?25l\x1b=a\x1b[Kb", "ab"),
            (b"10%\r20%\r\nend\r\n", "10%\n20%\nend\n"),
            (b"a\tx\x07", "a\tx"),
            ("Größe 🧭".as_bytes(), "Größe 🧭"),
            (b"a\xffb\xc3", "a\u{fffd}b"),
            (b"\xf0\x9f\x8c.", "\u{fffd}."),
            (b"\x00a\x9b", "a\u{fffd}"),
        ];
        for (raw, plain) in cases {
            for size in [1, 2, 3, raw.len()] {
                let mut terminal = Terminal::default();
                let parts = raw.chunks(size).map(|part| terminal.read(part));
                assert_eq!(parts.collect::<String>(), plain, "{raw:?} by {size}");
            }
        }
        // A step back does not reach what the windows already have.
        assert_eq!(Terminal::default().read(b"N\x08NA\x08AME"), "NAME");
    }

    #[test]
    fn what_the_shell_says_first_shows_only_if_the_command_never_ran() {
        for (raw, shown, rest) in [
            ("Welcome\n\nMARK\nMARK\n", "MARK\n", ""),
            ("\nMARK\n", "", ""),
            ("no such file\n", "", "no such file\n"),
        ] {
            for size in [1, raw.len()] {
                let mut printed = Printed::after("MARK".into());
                for part in raw.as_bytes().chunks(size) {
                    printed.read(part);
                }
                assert_eq!(printed.take()["text"], shown, "{raw:?}");
                assert_eq!(printed.finish(), rest.as_bytes(), "{raw:?}");
            }
        }
    }
}
