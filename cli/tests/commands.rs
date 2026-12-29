//! The commands and local routes of the real `fern`: arguments, exit code and output. What the
//! daemon or the store decides has its tests there. Each test has a folder and a daemon of its own.
#![cfg(unix)]
use fern::{local::workspace_id, store::Store};
use serde_json::{Value, json};
use std::{
    fs,
    io::{BufRead, BufReader, Read, Write},
    net::TcpStream,
    os::unix::process::ExitStatusExt,
    process::{Child, Stdio},
    time::{Duration, Instant},
};
use throwaway::Home;

mod throwaway;

/// One command: what is special about it, its arguments, its input, its exit code, and what it says
/// in this order. A success says it on stdout and a failure on stderr. The other one stays empty.
type Row<'a> = (&'a str, &'a [&'a str], &'a str, i32, &'a [&'a str]);

fn check(home: &Home, rows: &[Row]) {
    let mut failed = Vec::new();
    for (name, args, input, code, wanted) in rows {
        let (ended, output, errors) = home.run(args, input);
        let (said, other) = match code {
            0 => (&output, &errors),
            _ => (&errors, &output),
        };
        let mut rest = said.as_str();
        let complete = wanted.iter().all(|part| {
            let found = rest.split_once(part);
            rest = found.map_or(rest, |(_, after)| after);
            found.is_some()
        });
        // A pipe gets plain text, even when the terminal would show true color.
        if ended != Some(*code) || !complete || !other.is_empty() || said.contains('\x1b') {
            failed.push(format!(
                "{name}: fern {}\n  expected exit code {code} and {wanted:?}\n  got {ended:?}, output {output:?}, errors {errors:?}",
                args.join(" ")
            ));
        }
    }
    assert!(failed.is_empty(), "commands.rs\n{}", failed.join("\n"));
}

/// An output that its reader has already closed, as `head` does after its last line.
fn closed() -> Stdio {
    std::io::pipe().unwrap().1.into()
}

/// Runs each command with such an output. It must end by SIGPIPE, like other Unix programs.
fn check_unread(home: &Home, commands: &[&[&str]]) {
    let mut failed = Vec::new();
    for args in commands {
        let child = home.spawn(args, [Stdio::null(), closed(), Stdio::piped()]);
        let ended = child.wait_with_output().unwrap();
        let errors = String::from_utf8(ended.stderr).unwrap();
        if ended.status.signal() != Some(libc::SIGPIPE) || !errors.is_empty() {
            failed.push(format!(
                "fern {}: expected SIGPIPE, got {}, errors {errors:?}",
                args.join(" "),
                ended.status
            ));
        }
    }
    assert!(failed.is_empty(), "commands.rs\n{}", failed.join("\n"));
}

/// Killed at the end of a test, whatever its outcome.
struct Daemon(Child);

impl Drop for Daemon {
    fn drop(&mut self) {
        self.0.kill().ok();
        self.0.wait().ok();
    }
}

fn daemon(home: &Home) -> Daemon {
    let quiet = [(); 3].map(|()| Stdio::null());
    let daemon = Daemon(home.spawn(&["daemon"], quiet));
    until("the daemon", || answers(home).then_some(()));
    daemon
}

fn until<T>(what: &str, mut found: impl FnMut() -> Option<T>) -> T {
    let start = Instant::now();
    while start.elapsed() < Duration::from_secs(10) {
        if let Some(found) = found() {
            return found;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    panic!("never saw {what}");
}

/// A native request goes to the socket. Only the browser and OTLP use a port.
fn send(
    home: Option<&Home>,
    port: u16,
    start: &str,
    headers: &[(&str, &str)],
    body: &[u8],
) -> Option<Box<dyn Read>> {
    trait Socket: Read + Write {}
    impl<T: Read + Write> Socket for T {}
    let mut socket: Box<dyn Socket> = if let Some(home) = home {
        let io = std::os::unix::net::UnixStream::connect(home.path("ipc/api.sock")).ok()?;
        io.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
        Box::new(io)
    } else {
        let io = TcpStream::connect(("127.0.0.1", port)).ok()?;
        io.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
        Box::new(io)
    };
    let mut head = format!("{start} HTTP/1.1\r\ncontent-length: {}\r\n", body.len());
    if !headers.iter().any(|(name, _)| *name == "host") {
        head += &format!("host: 127.0.0.1:{port}\r\n");
    }
    for (name, value) in headers {
        head += &format!("{name}: {value}\r\n");
    }
    head += "connection: close\r\n\r\n";
    // The daemon may refuse a body before it has read all of it.
    let _ = socket.write_all(&[head.as_bytes(), body].concat());
    Some(socket)
}

/// The status code and the body of the answer.
fn ask(
    home: &Home,
    port: u16,
    start: &str,
    headers: &[(&str, &str)],
    body: &[u8],
) -> Option<(u16, String)> {
    let mut answer = Vec::new();
    // A connection closed with a part of the body unread ends in a reset, behind the answer.
    let _ = send(
        (port == home.ports[0]).then_some(home),
        port,
        start,
        headers,
        body,
    )?
    .read_to_end(&mut answer);
    let answer = String::from_utf8(answer).ok()?;
    let (head, body) = answer.split_once("\r\n\r\n")?;
    Some((head.split(' ').nth(1)?.parse().ok()?, body.to_owned()))
}

fn answers(home: &Home) -> bool {
    ask(home, home.ports[0], "GET /status", &[], b"").is_some_and(|(code, _)| code == 200)
}

/// The runs that the daemon knows.
fn runs(home: &Home) -> Vec<Value> {
    let (_, status) = ask(home, home.ports[0], "GET /status", &[], b"").unwrap();
    let mut status: Value = serde_json::from_str(&status).unwrap();
    serde_json::from_value(status["runs"].take()).unwrap()
}

/// Every line of a successful command as JSON.
fn lines(home: &Home, args: &[&str]) -> Vec<Value> {
    let (code, output, errors) = home.run(args, "");
    assert_eq!((code, errors.as_str()), (Some(0), ""), "fern {args:?}");
    let rows = output.lines().map(serde_json::from_str);
    rows.collect::<Result<_, _>>().unwrap()
}

/// The whole output of a successful command as JSON.
fn page(home: &Home, args: &[&str]) -> Value {
    let (code, output, errors) = home.run(args, "");
    assert_eq!((code, errors.as_str()), (Some(0), ""), "fern {args:?}");
    serde_json::from_str(&output).unwrap()
}

/// Closed before the daemon opens it.
async fn stored(home: &Home, give: impl AsyncFnOnce(&Store) -> anyhow::Result<()>) {
    let store = Store::open(&home.path("fern.db")).await.unwrap();
    give(&store).await.unwrap();
    store.close().await.unwrap();
}

const EVERY: [&str; 12] = [
    "status",
    "stop",
    "daemon",
    "config",
    "files",
    "history",
    "memory",
    "failures",
    "statusline",
    "tasks",
    "login",
    "logout",
];

#[test]
fn no_command_starts_with_the_folder_or_the_ports_of_an_installed_fern() {
    let home = Home::new();
    assert_eq!(home.refusal(&home.command(&["stop"])), None);
    let outside = std::env::temp_dir();
    let outside = outside.to_str().unwrap();
    for (name, value) in [
        ("FERN_HOME", None),
        ("FERN_HOME", Some(outside)),
        ("HOME", None),
        ("HOME", Some(outside)),
        ("FERN_HTTP_PORT", None),
        ("FERN_HTTP_PORT", Some("4319")),
        ("FERN_OTLP_PORT", None),
        ("FERN_OTLP_PORT", Some("4318")),
    ] {
        let mut command = home.command(&["stop"]);
        match value {
            Some(value) => command.env(name, value),
            None => command.env_remove(name),
        };
        let refused = home.refusal(&command);
        assert!(
            refused.is_some_and(|reason| reason.starts_with(name)),
            "commands.rs, {name} as {value:?}: expected a refusal"
        );
    }
    // The check holds for every test, because none of them starts a program in another way.
    for source in [include_str!("commands.rs"), include_str!("terminal.rs")] {
        assert!(!source.contains(concat!("Command", "::new")));
    }
}

#[test]
fn without_a_daemon_these_commands_answer_and_start_none() {
    let home = Home::new();
    let folder = home.path("Fern/workspace");
    let model = r#"{"model":{"display_name":"Opus 5.6"}}"#;
    let hook = r#"{"session_id":"s","hook_event_name":"Stop"}"#;
    check(
        &home,
        &[
            (
                "a status of nothing",
                &["status"],
                "",
                0,
                &[
                    "Not signed in",
                    "Not set",
                    "stopped",
                    "daemon stopped",
                    "claude  not installed",
                ],
            ),
            ("nothing to stop", &["stop"], "", 0, &["Nothing running."]),
            (
                "the longer way to stop",
                &["daemon", "stop"],
                "",
                0,
                &["Nothing running."],
            ),
            (
                "a status line without a daemon",
                &["statusline"],
                model,
                0,
                &["Opus 5.6\n"],
            ),
            (
                "a hook that reaches nobody",
                &["hook", "--run", "r1"],
                hook,
                1,
                &["/hook"],
            ),
            (
                "the workspace nobody chose",
                &["config", "get", "workspace"],
                "",
                0,
                &[folder.to_str().unwrap()],
            ),
            (
                "no history to measure",
                &["memory", "impact"],
                "",
                1,
                &["No local history found."],
            ),
            ("no sign-in to end", &["logout"], "", 0, &["Not signed in."]),
            (
                "a sign-in without a terminal",
                &["login"],
                "",
                1,
                &["Run fern login in an interactive terminal."],
            ),
        ],
    );
    // Whoever starts a daemon opens its log first.
    assert!(!home.path("daemon.log").exists() && !home.path("fern.db").exists());
}

#[test]
fn arguments_a_command_cannot_use_are_refused_before_anything_happens() {
    let home = Home::new();
    const AREA: &str = "Use fern history [search|export] or fern memory [list|recall].";
    const CONFIG: &str = "Use fern config set workspace <path>";
    let mut rows: Vec<Row> = vec![
        (
            "no such part",
            &["daemon", "x"],
            "",
            1,
            &["fern daemon [stop]"],
        ),
        ("no setting", &["config"], "", 1, &[CONFIG]),
        ("another setting", &["config", "get", "x"], "", 1, &[CONFIG]),
        (
            "no folder",
            &["config", "set", "workspace"],
            "",
            1,
            &[CONFIG],
        ),
        ("no run", &["files"], "", 1, &["Use fern files --run <run>"]),
        (
            "a sequence that is no number",
            &["files", "--run", "r", "--after", "x"],
            "",
            1,
            &["invalid digit"],
        ),
        (
            "a sequence below zero",
            &["files", "--run", "r", "--after", "-1"],
            "",
            1,
            &["--after needs a value"],
        ),
        ("no run", &["tasks"], "", 1, &["Use fern tasks --run <run>"]),
        ("no such part", &["history", "delete"], "", 1, &[AREA]),
        ("no such part", &["memory", "reset"], "", 1, &[AREA]),
        ("no run", &["hook"], "", 1, &["fern hook --run <run>"]),
        ("a word", &["status", "x"], "", 1, &["Use fern status."]),
        ("a word", &["stop", "x"], "", 1, &["Use fern stop."]),
        ("a word", &["logout", "x"], "", 1, &["Use fern logout."]),
        (
            "an option of another command",
            &["stop", "--run", "r"],
            "",
            1,
            &["Use fern stop."],
        ),
        (
            "a word behind the options",
            &["stop", "--", "x"],
            "",
            1,
            &["Use fern stop."],
        ),
        (
            "input that is no JSON",
            &["statusline"],
            "x",
            1,
            &["fern: "],
        ),
        (
            "an option before another one",
            &["--full", "--help"],
            "",
            1,
            &["unknown option --full"],
        ),
    ];
    let unknown = EVERY.map(|command| [command, "--bogus"]);
    for args in &unknown {
        rows.push((
            "an unknown option",
            args,
            "",
            1,
            &["unknown option --bogus"],
        ));
    }
    check(&home, &rows);
    let left: Vec<_> = fs::read_dir(home.path("")).unwrap().collect();
    assert!(left.is_empty(), "commands.rs, left behind: {left:?}");
}

#[test]
fn a_chosen_workspace_is_the_one_used_from_then_on() {
    let home = Home::new();
    let chosen = home.path("").canonicalize().unwrap().join("work");
    let chosen = format!("{}\n", chosen.display());
    for args in [
        &["config", "set", "workspace", "work"][..],
        &["config", "get", "workspace"],
    ] {
        let said = home.run(args, "");
        assert_eq!(said, (Some(0), chosen.clone(), String::new()), "{args:?}");
    }
    assert!(home.path("work/runs").is_dir());
}

#[test]
fn a_saved_sign_in_is_used_shown_and_removed_without_a_network() {
    let home = Home::new();
    let session = json!({"access_token":"a","refresh_token":"r","user_id":"u",
        "email":"fern@example.org","expires_at":4_102_444_800_i64,
        "notice_version":fern::account::NOTICE_VERSION});
    fs::write(home.path("session.json"), session.to_string()).unwrap();
    let clients = ["claude  not installed", "codex", "agy"];
    let mut login = vec!["Signed in as fern@example.org\n"];
    login.extend(clients);
    check(
        &home,
        &[
            ("a sign-in that still holds", &["login"], "", 0, &login),
            (
                "the account in the status",
                &["status"],
                "",
                0,
                &["Account", "fern@example.org", "Default"],
            ),
            ("the end of it", &["logout"], "", 0, &["Signed out."]),
            (
                "the status after it",
                &["status"],
                "",
                0,
                &["Account", "Not signed in"],
            ),
        ],
    );
    assert!(!home.path("session.json").exists());
    // Only a daemon would have used the sign-in for a request.
    assert!(!home.path("daemon.log").exists());
}

#[test]
fn every_action_of_the_apps_terminal_starts_with_the_daemon_it_needs() {
    let home = Home::new();
    // The daemon leaves the process group of this test. `stop` is what ends it.
    struct Stop<'a>(&'a Home);
    impl Drop for Stop<'_> {
        fn drop(&mut self) {
            if answers(self.0) {
                self.0.run(&["stop"], "");
            }
        }
    }
    let _stop = Stop(&home);
    let version = format!("running  v{}", env!("CARGO_PKG_VERSION"));
    let rows: &[Row] = &[
        (
            "no failures yet, and the first command that needs a daemon",
            &["failures"],
            "",
            0,
            &[
                "past 14 days\n",
                "Worker models",
                "none",
                "bad briefs",
                "none",
            ],
        ),
        (
            "the daemon it started",
            &["status"],
            "",
            0,
            &[&version, "workers  none", "none reported", "local db"],
        ),
        (
            "the preferences without a terminal",
            &["pref"],
            "",
            0,
            &["Not set", "Set it without a terminal"],
        ),
        ("the help", &["help"], "", 0, &["fern status"]),
        // The browser opens only from a terminal.
        ("a sign-in", &["login"], "", 1, &["fern: sign in first."]),
        ("its end", &["logout"], "", 0, &["Not signed in."]),
        (
            "the end of the daemon",
            &["stop"],
            "",
            0,
            &["  Stopped daemon, 0 agents and 0 viewers.\n"],
        ),
    ];
    check(&home, rows);
    assert!(TcpStream::connect(("127.0.0.1", home.ports[0])).is_err());
    let mut tried: Vec<_> = rows.iter().map(|row| row.1[0]).collect();
    let mut offered = fern::args::TERMINAL.to_vec();
    tried.sort_unstable();
    offered.sort_unstable();
    assert_eq!(tried, offered);
}

#[test]
fn a_command_whose_output_nobody_reads_ends_without_a_word() {
    let home = Home::new();
    let session = json!({"access_token":"a","refresh_token":"r","user_id":"u",
        "email":"fern@example.org","expires_at":4_102_444_800_i64,
        "notice_version":fern::account::NOTICE_VERSION});
    fs::write(home.path("session.json"), session.to_string()).unwrap();
    // Before a daemon runs, because it would use the sign-in for a request.
    check_unread(&home, &[&["login"], &["logout"]]);
    assert!(!home.path("session.json").exists());
    // These serve somebody else than the reader of their output, so they go on without one.
    let quiet = [Stdio::null(), closed(), Stdio::null()];
    let _daemon = Daemon(home.spawn(&["daemon"], quiet));
    until("the daemon", || answers(&home).then_some(()));
    let pipes = || [Stdio::piped(), closed(), Stdio::piped()];
    let milestone = json!({"tool_name":"mcp__fern__milestones","agent_id":"a1","tool_input":{}});
    let mut hook = home.spawn(&["hook", "--run", "r1"], pipes());
    writeln!(hook.stdin.take().unwrap(), "{milestone}").unwrap();
    let ended = hook.wait_with_output().unwrap();
    let errors = String::from_utf8(ended.stderr).unwrap();
    assert_eq!((ended.status.code(), errors.as_str()), (Some(0), ""));
    let mut relay = Daemon(home.spawn(&["mcp", "--run", "r1"], pipes()));
    let ping = json!({"jsonrpc":"2.0","id":1,"method":"ping"});
    writeln!(relay.0.stdin.as_mut().unwrap(), "{ping}").unwrap();
    // It has asked the daemon before it finds nobody to give the reply to.
    let mut said = String::new();
    let errors = relay.0.stderr.take().unwrap();
    BufReader::new(errors).read_line(&mut said).unwrap();
    assert!(said.starts_with("fern: Broken pipe"), "{said}");
    drop(relay.0.stdin.take());
    assert_eq!(relay.0.wait().unwrap().code(), Some(1));
    check_unread(
        &home,
        &[
            &["help"],
            &["--version"],
            &["config", "get", "workspace"],
            &["pref"],
            &["status"],
            &["failures"],
            &["memory"],
            &["memory", "impact"],
            &["stop"],
        ],
    );
    // An error has nobody to read it either.
    let mut refused = home.spawn(&["x"], [Stdio::null(), closed(), closed()]);
    assert_eq!(refused.wait().unwrap().code(), Some(1));
}

#[test]
fn a_second_daemon_gives_up_and_leaves_the_first_alone() {
    let home = Home::new();
    let _daemon = daemon(&home);
    let rows: &[Row] = &[(
        "the ports are taken",
        &["daemon"],
        "",
        1,
        &["Address already in use"],
    )];
    check(&home, rows);
    assert!(answers(&home));
    assert_eq!(page(&home, &["history"])["items"], json!([]));
}

#[tokio::test]
async fn files_prints_every_page_of_the_run_and_agent_it_is_asked_for() {
    let home = Home::new();
    // A page holds 256 rows.
    let file = |run: &str, agent: &str, n: usize| {
        json!({"file":{"run_id":run,"agent_id":agent,"kind":"modified","ts_ms":fern::now_ms(),
            "path":format!("src/{n}.rs")}})
    };
    let mut files: Vec<_> = (0..300).map(|n| file("r1", "w1", n)).collect();
    files.push(file("r1", "w2", 300));
    files.push(file("r2", "w1", 301));
    stored(&home, async |store| store.write(files).await.map(drop)).await;
    let _daemon = daemon(&home);
    let paths = |args: &[&str]| -> Vec<String> {
        let rows = lines(&home, &[&["files", "--run"], args].concat());
        let paths = rows.iter().map(|row| row["path"].as_str().unwrap());
        paths.map(str::to_owned).collect()
    };
    let named = |rows: std::ops::Range<usize>| -> Vec<String> {
        rows.map(|n| format!("src/{n}.rs")).collect()
    };
    let rows = [
        ("two pages of a run", &["r1"][..], named(0..301)),
        ("one agent", &["r1", "--agent", "w1"], named(0..300)),
        (
            "after a sequence",
            &["r1", "--after", "299"],
            named(299..301),
        ),
        ("a run without files", &["r3"], named(0..0)),
    ];
    for (name, args, wanted) in rows {
        let found = paths(args);
        assert_eq!(found, wanted, "commands.rs, fern files: {name}");
    }
    check_unread(&home, &[&["files", "--run", "r1"]]);
}

#[tokio::test]
async fn tasks_prints_the_queue_of_one_run() {
    let home = Home::new();
    stored(&home, async |_| Ok(())).await;
    // Written directly, because `task_queue` takes a task only for a client that is installed.
    let file = rusqlite::Connection::open(home.path("fern.db")).unwrap();
    let rows = "INSERT INTO tasks (run_id, task_id, created_by, title, brief, kind, full_access,
        after, held, position, state, attempt, created_ms, updated_ms, extra)
        VALUES ('r1', 't1', 'lead', 'Read the parser', 'Read it.', 'explore', 1,
            '[]', 1, 1, 'queued', 0, 1, 1, '{}'),
        ('r2', 't1', 'lead', 'Another run', 'Read it.', 'explore', 1,
            '[]', 1, 1, 'queued', 0, 1, 1, '{}')";
    file.execute_batch(rows).unwrap();
    drop(file);
    let _daemon = daemon(&home);
    let rows = lines(&home, &["tasks", "--run", "r1"]);
    assert_eq!(rows.len(), 1, "{rows:?}");
    assert_eq!(rows[0]["title"], "Read the parser");
    assert_eq!(rows[0]["state"], "queued");
    assert!(lines(&home, &["tasks", "--run", "r3"]).is_empty());
    check_unread(&home, &[&["tasks", "--run", "r1"]]);
}

#[tokio::test]
async fn history_prints_what_happened_in_this_folder() {
    let home = Home::new();
    fs::create_dir(home.path("other")).unwrap();
    let here = workspace_id(&home.path("")).unwrap();
    let there = workspace_id(&home.path("other")).unwrap();
    // An export asks for 100 events at a time.
    let count = 230;
    stored(&home, async |store| {
        for n in 0..=count {
            let (folder, kind) = match n {
                0 => (&there, "session.opened"),
                7 => (&here, "session.closed"),
                _ => (&here, "session.opened"),
            };
            store
                .ledger(
                    json!({"op":"append","workspace_id":folder,"profile_id":"local",
                    "event_id":format!("e{n}"),"source":"cli","kind":kind}),
                )
                .await?;
        }
        Ok(())
    })
    .await;
    let _daemon = daemon(&home);
    let ids = |rows: &[Value]| -> Vec<String> {
        let ids = rows.iter().map(|row| row["event_id"].as_str().unwrap());
        ids.map(str::to_owned).collect()
    };
    let named = |rows: std::ops::RangeInclusive<usize>| -> Vec<String> {
        rows.map(|n| format!("e{n}")).collect()
    };
    let all = lines(&home, &["history", "export"]);
    assert_eq!(ids(&all), named(1..=count), "commands.rs, every page");
    let after = all[count - 3]["seq"].to_string();
    let rest = lines(&home, &["history", "export", "--after", &after]);
    assert_eq!(ids(&rest), named(count - 1..=count), "commands.rs, --after");
    let first = page(&home, &["history"]);
    let first = first["items"].as_array().unwrap();
    assert_eq!(ids(first), named(1..=100), "commands.rs, one page");
    let found = page(&home, &["history", "search", "session", "closed"]);
    let found = found["items"].as_array().unwrap();
    assert_eq!(ids(found), ["e7"], "commands.rs, two words");
    check_unread(&home, &[&["history"], &["history", "export"]]);
}

#[tokio::test]
async fn memory_prints_the_notes_of_this_folder() {
    let home = Home::new();
    fs::create_dir(home.path("other")).unwrap();
    let here = workspace_id(&home.path("")).unwrap();
    let there = workspace_id(&home.path("other")).unwrap();
    stored(&home, async |store| {
        for (folder, text) in [
            (&here, "Use pnpm for package installs."),
            (&here, "Write tests in tables."),
            (&there, "Use npm for package installs."),
        ] {
            store
                .memory(
                    json!({"op":"save","workspace_id":folder,"profile_id":"local",
                    "scope":"workspace","text":text}),
                )
                .await?;
        }
        Ok(())
    })
    .await;
    let _daemon = daemon(&home);
    for (name, args, wanted) in [
        ("every note", &["memory"][..], 2),
        (
            "what fits a request",
            &["memory", "recall", "install", "packages"],
            1,
        ),
    ] {
        let found = page(&home, args);
        let texts: Vec<_> = found["items"].as_array().unwrap().iter().collect();
        assert_eq!(texts.len(), wanted, "commands.rs, {name}: {found}");
        let pnpm = |note: &&Value| note["text"] == "Use pnpm for package installs.";
        assert!(texts.iter().any(pnpm), "commands.rs, {name}: {found}");
    }
}

#[tokio::test]
async fn memory_impact_counts_one_folder_or_all_without_a_daemon() {
    let home = Home::new();
    fs::create_dir(home.path("other")).unwrap();
    let folders = ["", "other"].map(|name| workspace_id(&home.path(name)).unwrap());
    stored(&home, async |store| {
        for folder in &folders {
            let scope = |op: &str| json!({"op":op,"workspace_id":folder,"profile_id":"local"});
            let mut learn = scope("settings");
            learn["learning"] = true.into();
            store.memory(learn).await?;
            let mut used = scope("impact_record");
            used["outcome"] = "skip".into();
            store.memory(used).await?;
        }
        Ok(())
    })
    .await;
    for (args, offered) in [
        (&["memory", "impact"][..], 1),
        (&["memory", "impact", "all"], 2),
    ] {
        let totals = page(&home, args);
        assert_eq!(totals["weeks"][0]["offered"], offered, "{args:?} {totals}");
    }
    assert!(!home.path("daemon.log").exists());
}

#[test]
fn a_status_line_reports_the_quota_that_status_shows() {
    let home = Home::new();
    let _daemon = daemon(&home);
    let input = json!({"model":{"display_name":"Opus 5.6"},"rate_limits":{
        "five_hour":{"used_percentage":41.6,"resets_at":4_102_444_800_i64},
        "seven_day":{"used_percentage":130}}});
    check(
        &home,
        &[
            (
                "only the model reaches the client",
                &["statusline"],
                &input.to_string(),
                0,
                &["Opus 5.6\n"],
            ),
            (
                "both windows",
                &["status"],
                "",
                0,
                &["Quota", "Claude", "42%", "100%", "Sync"],
            ),
        ],
    );
}

#[test]
fn a_hook_reports_for_the_run_and_the_agent_it_names() {
    let home = Home::new();
    let _daemon = daemon(&home);
    let start = |session: &str, id: &str| {
        json!({"hook_event_name":"SubagentStart","session_id":session,"agent_id":id}).to_string()
    };
    check(
        &home,
        &[
            (
                "the Orchestrator's hook",
                &["hook", "--run", "r1"],
                &start("s1", "a1"),
                0,
                &[],
            ),
            (
                "an agent's hook",
                &["hook", "--run", "r1", "--agent", "w1"],
                &start("s2", "a2"),
                0,
                &[],
            ),
        ],
    );
    let stream = send(
        Some(&home),
        home.ports[0],
        "GET /stream?run=r1&snapshot",
        &[],
        b"",
    )
    .unwrap();
    let mut parents = Vec::new();
    for line in BufReader::new(stream).lines().map(Result::unwrap) {
        // Between the rows are the sizes of the chunks.
        let Ok(row) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if row["snapshot"] == "end" {
            break;
        }
        if row["agent"]["parent_id"].is_string() {
            parents.push((
                row["agent"]["agent_id"].clone(),
                row["agent"]["parent_id"].clone(),
            ));
        }
    }
    let wanted = [("a1", "lead"), ("a2", "w1")];
    assert_eq!(
        parents,
        wanted.map(|(id, parent)| (json!(id), json!(parent)))
    );
}

/// One telemetry record of Claude Code, as OTLP protobuf.
fn telemetry(run: &str, key: &str) -> Vec<u8> {
    fn field(number: u8, value: &[u8]) -> Vec<u8> {
        let len = u8::try_from(value.len()).unwrap();
        // Two bytes hold every length here, and a varint may be longer than it has to be.
        [&[number << 3 | 2, len | 0x80, len >> 7], value].concat()
    }
    let pair = |key: &str, value: &str| {
        [
            field(1, key.as_bytes()),
            field(2, &field(1, value.as_bytes())),
        ]
        .concat()
    };
    let resource = [
        ("service.name", "claude-code"),
        ("fern.run", run),
        ("fern.auth", key),
    ];
    let resource = resource.map(|(key, value)| field(1, &pair(key, value)));
    let record = [
        ("event.name", "api_request"),
        ("session.id", run),
        ("query_source", "sdk"),
    ];
    let record = record.map(|(key, value)| field(6, &pair(key, value)));
    let logs = field(2, &field(2, &record.concat()));
    field(1, &[field(1, &resource.concat()), logs].concat())
}

#[test]
fn loopback_refuses_private_routes_and_unsigned_telemetry() {
    let home = Home::new();
    let _daemon = daemon(&home);
    let [http, logs] = home.ports;
    use std::os::unix::fs::PermissionsExt;
    for path in ["ipc", "ipc/api.sock", "ipc/telemetry"] {
        assert_eq!(
            fs::metadata(home.path(path)).unwrap().permissions().mode() & 0o077,
            0,
            "{path}"
        );
    }
    let body = telemetry("unsigned", "");
    let mut accepted = Vec::new();
    for (port, start, data) in [
        (http, "GET /stream?run=r&snapshot=1", &[][..]),
        (http, "GET /status", &[]),
        (logs, "POST /v1/logs", body.as_slice()),
        (http, "POST /stop", &[]),
    ] {
        let mut socket = send(None, port, start, &[("x-fern-stop", "1")], data).unwrap();
        let mut status = String::new();
        BufReader::new(&mut socket).read_line(&mut status).unwrap();
        if !status.starts_with("HTTP/1.1 4") {
            accepted.push(start);
        }
    }
    assert!(accepted.is_empty(), "accepted {accepted:?}");
    assert!(answers(&home));
    assert!(runs(&home).is_empty());
}

#[test]
fn the_local_routes_take_records_only_from_this_computer_and_within_a_limit() {
    let home = Home::new();
    let _daemon = daemon(&home);
    let [http, logs] = home.ports;
    let hook = |run: &str| {
        let body = json!({"session_id":run,"hook_event_name":"Stop"});
        body.to_string().into_bytes()
    };
    let padded = |mut body: Vec<u8>, size: usize, with: u8| {
        body.resize(size, with);
        body
    };
    let key = fs::read_to_string(home.path("ipc/telemetry")).unwrap();
    let telemetry = |run| telemetry(run, &key);
    let mut gzip = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
    gzip.write_all(&telemetry("zipped")).unwrap();
    let gzip = gzip.finish().unwrap();
    let json = ("content-type", "application/json");
    let foreign = ("host", "fern.example:4319");
    let page = ("origin", "https://example.org");
    const MIB: usize = 1024 * 1024;
    // The name is the run of the record. Only a record that was taken makes it known.
    type Case<'a> = (&'a str, u16, &'a [(&'a str, &'a str)], Vec<u8>, u16);
    let cases: &[Case] = &[
        ("hook", http, &[json], hook("hook"), 200),
        (
            "hook from another host",
            http,
            &[json, foreign],
            hook("x"),
            403,
        ),
        ("hook from a web page", http, &[json, page], hook("x"), 403),
        ("hook without a session", http, &[json], b"{}".into(), 400),
        ("hook that is cut off", http, &[json], b"{\"a".into(), 400),
        (
            "hook at the limit",
            http,
            &[json],
            padded(hook("largest"), 8 * MIB, b' '),
            200,
        ),
        (
            "hook over the limit",
            http,
            &[json],
            padded(hook("x"), 8 * MIB + 1, b' '),
            413,
        ),
        ("telemetry", logs, &[], telemetry("telemetry"), 200),
        ("zipped", logs, &[("content-encoding", "gzip")], gzip, 200),
        (
            "telemetry from another host",
            logs,
            &[foreign],
            telemetry("x"),
            403,
        ),
        (
            "telemetry from a web page",
            logs,
            &[page],
            telemetry("x"),
            403,
        ),
        (
            "telemetry that is cut off",
            logs,
            &[],
            telemetry("x")[..9].into(),
            400,
        ),
        (
            "telemetry over the limit",
            logs,
            &[],
            padded(telemetry("x"), 8 * MIB + 1, 0),
            413,
        ),
    ];
    let mut failed = Vec::new();
    for (name, port, headers, body, wanted) in cases {
        let route = if *port == http { "/hook" } else { "/v1/logs" };
        let answer = ask(&home, *port, &format!("POST {route}"), headers, body);
        let code = answer.map(|(code, _)| code);
        if code != Some(*wanted) {
            failed.push(format!("{name}: expected {wanted}, got {code:?}"));
        }
    }
    let mut known: Vec<_> = runs(&home).iter().map(|run| run["run"].clone()).collect();
    known.sort_by_key(|run| run.to_string());
    if known != ["hook", "largest", "telemetry", "zipped"] {
        failed.push(format!(
            "recorded: expected the four taken ones, got {known:?}"
        ));
    }
    assert!(failed.is_empty(), "commands.rs\n{}", failed.join("\n"));
}
