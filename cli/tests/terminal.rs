//! Exercise the unpacked release (or Cargo binary) without other executables on PATH.
#![cfg(unix)]
use serde_json::{Value, json};
use std::{
    env,
    fs::{self, File},
    io::{Read, Write},
    os::fd::{AsRawFd, FromRawFd},
    path::Path,
    process::{Child, Command, Stdio},
    ptr,
    time::{Duration, Instant},
};

fn fern(home: &Path) -> Command {
    let mut cmd = Command::new(
        env::var_os("FERN_TEST_BIN").unwrap_or_else(|| env!("CARGO_BIN_EXE_fern").into()),
    );
    cmd.env_clear()
        .env("PATH", home)
        .env("HOME", home)
        .env("FERN_HOME", home)
        .env("TERM", "xterm-256color")
        .env("FERN_TRUECOLOR", "1")
        .current_dir(home);
    cmd
}
#[test]
fn standalone_commands() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path();
    let cli = |args: &[&str], success: bool| {
        let out = fern(home).args(args).output().unwrap();
        assert_eq!(out.status.success(), success, "{args:?} {out:?}");
        String::from_utf8([out.stdout, out.stderr].concat()).unwrap()
    };
    assert_eq!(cli(&["--version"], true).trim(), env!("CARGO_PKG_VERSION"));
    let help = cli(&["help"], true);
    assert!(help.contains("fern models check") && help.contains("--no-orchestrator"));
    assert!(!help.contains("--full"));
    assert!(cli(&["--full", "--help"], false).contains("unknown option --full"));
    let usage = cli(&["models", "check", "--help"], true);
    assert!(usage.starts_with("Usage: fern models check\n"));
    assert!(usage.contains("catalog") && usage.contains("partial results"));
    assert_eq!(cli(&["models", "-h"], true), usage);
    for args in [
        &["models"][..],
        &["models", "list"],
        &["models", "check", "extra"],
    ] {
        assert_eq!(cli(args, false), format!("fern: {usage}"));
    }
    assert!(cli(&["removed"], false).contains("no command"));
    cli(&["pref", "codex", "gpt-6.3-astra"], true);
    assert!(cli(&["pref"], true).contains("gpt-6.3-astra"));
    cli(&["pref", "--clear"], true);
    cli(&["pref", "agy", "gemini-4-argon"], false);
    let mut hook = fern(home)
        .args(["hook", "--run", "r1"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let input = json!({"tool_name":"mcp__fern__milestones","agent_id":"w1","tool_input":{"done":2,"total":4}});
    serde_json::to_writer(hook.stdin.take().unwrap(), &input).unwrap();
    let output = hook.wait_with_output().unwrap();
    assert!(output.status.success());
    let reply: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(
        reply["hookSpecificOutput"]["updatedInput"],
        json!({"agent":"w1","done":2,"total":4})
    );
    assert!(!home.join("fern.db").exists());
}

struct Terminal {
    master: File,
    slave: File,
}
impl Terminal {
    fn open() -> Self {
        let (mut master, mut slave) = (-1, -1);
        // SAFETY: openpty initializes two owned descriptors on success. All other arguments are optional.
        unsafe {
            assert_eq!(
                libc::openpty(
                    &mut master,
                    &mut slave,
                    ptr::null_mut(),
                    ptr::null_mut(),
                    ptr::null_mut()
                ),
                0
            );
            Self {
                master: File::from_raw_fd(master),
                slave: File::from_raw_fd(slave),
            }
        }
    }
    fn resize(&self, cols: u16, rows: u16) {
        let size = libc::winsize {
            ws_row: rows,
            ws_col: cols,
            ws_xpixel: 0,
            ws_ypixel: 0,
        };
        // SAFETY: the slave remains open and TIOCSWINSZ reads one winsize.
        assert_eq!(
            unsafe { libc::ioctl(self.slave.as_raw_fd(), libc::TIOCSWINSZ, &size) },
            0
        );
    }
    fn mode(&self) -> libc::termios {
        let mut mode = std::mem::MaybeUninit::uninit();
        // SAFETY: tcgetattr initializes mode on success.
        unsafe {
            assert_eq!(
                libc::tcgetattr(self.slave.as_raw_fd(), mode.as_mut_ptr()),
                0
            );
            mode.assume_init()
        }
    }
    fn readable(&self, wait: Duration) -> bool {
        let mut fd = libc::pollfd {
            fd: self.master.as_raw_fd(),
            events: libc::POLLIN,
            revents: 0,
        };
        // SAFETY: poll receives precisely one initialized descriptor.
        let result = unsafe { libc::poll(&mut fd, 1, wait.as_millis() as i32) };
        assert!(result >= 0);
        result > 0
    }
    fn until(&mut self, marker: &str) -> String {
        let deadline = Instant::now() + Duration::from_secs(8);
        let mut output = Vec::new();
        let mut buf = [0; 8192];
        loop {
            assert!(
                Instant::now() < deadline
                    && self.readable(deadline.saturating_duration_since(Instant::now())),
                "waiting for {marker:?} in {:?}",
                String::from_utf8_lossy(&output)
            );
            let n = self.master.read(&mut buf).unwrap();
            assert!(n > 0);
            output.extend_from_slice(&buf[..n]);
            if output.windows(marker.len()).any(|s| s == marker.as_bytes()) {
                return String::from_utf8_lossy(&output).into_owned();
            }
        }
    }
}
struct Viewer(Child);
impl Drop for Viewer {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[test]
fn picker_navigates_and_restores_terminal() {
    picker_session(false);
}

#[test]
fn picker_keeps_input_queued_across_menus() {
    picker_session(true);
}

fn picker_session(queued: bool) {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path();
    let mut tty = Terminal::open();
    let original = tty.mode();
    tty.resize(88, 24);
    let fd = || tty.slave.try_clone().unwrap();
    let mut picker = Viewer(
        fern(home)
            .arg("pref")
            .stdin(fd())
            .stdout(fd())
            .stderr(fd())
            .spawn()
            .unwrap(),
    );
    tty.until("Leave unset");
    if queued {
        tty.master.write_all(b"\rj\r\x1b[Bk\r").unwrap();
    } else {
        tty.master.write_all(b"\r").unwrap();
        tty.until("Antigravity");
        tty.master.write_all(b"j\r").unwrap();
        tty.until("gpt-6.3-astra");
        tty.master.write_all(b"\x1b[Bk\r").unwrap();
    }
    tty.until("Default set to");
    assert!(picker.0.wait().unwrap().success());
    assert_eq!(tty.mode().c_lflag, original.c_lflag);
    let saved: Value =
        serde_json::from_slice(&fs::read(home.join("preferences.json")).unwrap()).unwrap();
    assert_eq!(saved["harness"], "codex");
    assert_eq!(saved["model"], "gpt-6.3-astra");
}
