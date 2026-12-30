//! A throwaway Heldout for one test: the built program, a folder and two ports of its own.
//! Only this file starts the program, so no test can reach the daemon of whoever runs it.
use std::{
    env, fs,
    net::TcpListener,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
};

/// The ports of an installed Heldout, and what a program without the variables would use.
const INSTALLED: [&str; 2] = ["4318", "4319"];

pub struct Home {
    dir: tempfile::TempDir,
    pub ports: [u16; 2],
}

impl Home {
    pub fn new() -> Self {
        // The path of a private socket must stay short.
        let dir = tempfile::Builder::new()
            .prefix("heldout-")
            .tempdir()
            .unwrap();
        let free = [(); 2].map(|()| TcpListener::bind("127.0.0.1:0").unwrap());
        let ports = free.map(|port| port.local_addr().unwrap().port());
        Self { dir, ports }
    }

    pub fn path(&self, name: &str) -> PathBuf {
        self.dir.path().join(name)
    }

    pub fn command(&self, args: &[&str]) -> Command {
        // The unpacked release in `scripts/package`, or else what Cargo built.
        let program = env::var_os("HELDOUT_TEST_BIN");
        let mut command = Command::new(program.unwrap_or(env!("CARGO_BIN_EXE_heldout").into()));
        command
            .args(args)
            .env_clear()
            // No other program is on the path, so no real client is asked for its sign-in.
            .env("PATH", self.dir.path())
            .env("HOME", self.dir.path())
            .env("HELDOUT_HOME", self.dir.path())
            .env("HELDOUT_HTTP_PORT", self.ports[0].to_string())
            .env("HELDOUT_OTLP_PORT", self.ports[1].to_string())
            .env("TERM", "xterm-256color")
            .env("HELDOUT_TRUECOLOR", "1")
            .current_dir(self.dir.path());
        command
    }

    /// Why this command must not start: it would find the folder or the ports of an installed Heldout.
    pub fn refusal(&self, command: &Command) -> Option<String> {
        let value = |name: &str| {
            let mut vars = command.get_envs();
            vars.find(|(key, _)| *key == name)?.1?.to_str()
        };
        let root = self.dir.path();
        let folder = |name| value(name).is_some_and(|dir| Path::new(dir).starts_with(root));
        let port = |name| value(name).is_some_and(|port| !INSTALLED.contains(&port));
        let safe = [
            ("HOME", folder("HOME")),
            ("HELDOUT_HOME", folder("HELDOUT_HOME")),
            ("HELDOUT_HTTP_PORT", port("HELDOUT_HTTP_PORT")),
            ("HELDOUT_OTLP_PORT", port("HELDOUT_OTLP_PORT")),
        ];
        let (name, _) = safe.into_iter().find(|(_, safe)| !safe)?;
        Some(format!(
            "{name} is {:?}, outside this test's own Heldout",
            value(name)
        ))
    }

    pub fn spawn(&self, args: &[&str], [stdin, stdout, stderr]: [Stdio; 3]) -> Child {
        let mut command = self.command(args);
        if let Some(reason) = self.refusal(&command) {
            panic!("heldout {args:?} was not started: {reason}");
        }
        command.stdin(stdin).stdout(stdout).stderr(stderr);
        command.spawn().unwrap()
    }

    /// Runs one command to its end with this input. Returns its exit code, output and errors.
    pub fn run(&self, args: &[&str], input: &str) -> (Option<i32>, String, String) {
        let given = self.path("stdin");
        fs::write(&given, input).unwrap();
        let input = fs::File::open(&given).unwrap();
        fs::remove_file(given).unwrap();
        let child = self.spawn(args, [input.into(), Stdio::piped(), Stdio::piped()]);
        let output = child.wait_with_output().unwrap();
        let text = |bytes| String::from_utf8(bytes).unwrap();
        (
            output.status.code(),
            text(output.stdout),
            text(output.stderr),
        )
    }
}
