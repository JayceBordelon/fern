//! Exercise the unpacked release (or Cargo binary) without other executables on PATH.
#![cfg(unix)]
use serde_json::{Value, json};
use std::{
    fs::{self, File},
    io::{Read, Write},
    os::fd::{AsRawFd, FromRawFd},
    process::{Child, Stdio},
    ptr,
    time::{Duration, Instant},
};
use throwaway::Home;

mod throwaway;

#[test]
fn standalone_commands() {
    let home = Home::new();
    let cli = |args: &[&str], success: bool| {
        let (code, out, errors) = home.run(args, "");
        assert_eq!(code == Some(0), success, "{args:?} {out} {errors}");
        out + &errors
    };
    assert_eq!(cli(&["--version"], true).trim(), env!("CARGO_PKG_VERSION"));
    let help = cli(&["help"], true);
    assert!(help.contains("heldout models check") && help.contains("--no-orchestrator"));
    assert!(!help.contains("--full"));
    let usage = cli(&["models", "check", "--help"], true);
    assert!(usage.starts_with("Usage: heldout models check\n"));
    assert!(usage.contains("catalog") && usage.contains("partial results"));
    assert_eq!(cli(&["models", "-h"], true), usage);
    for args in [
        &["models"][..],
        &["models", "list"],
        &["models", "check", "extra"],
    ] {
        assert_eq!(cli(args, false), format!("heldout: {usage}"));
    }
    assert!(cli(&["removed"], false).contains("no command"));
    cli(&["pref", "codex", "gpt-6.3-astra"], true);
    assert!(cli(&["pref"], true).contains("gpt-6.3-astra"));
    cli(&["pref", "--clear"], true);
    cli(&["pref", "agy", "gemini-4-argon"], false);
    let input = json!({"tool_name":"mcp__heldout__milestones","agent_id":"w1","tool_input":{"done":2,"total":4}});
    let (code, output, _) = home.run(&["hook", "--run", "r1"], &input.to_string());
    assert_eq!(code, Some(0));
    let reply: Value = serde_json::from_str(&output).unwrap();
    assert_eq!(
        reply["hookSpecificOutput"]["updatedInput"],
        json!({"agent":"w1","done":2,"total":4})
    );
    assert!(!home.path("heldout.db").exists());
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
    let home = Home::new();
    let mut tty = Terminal::open();
    let original = tty.mode();
    tty.resize(88, 24);
    let fd = || Stdio::from(tty.slave.try_clone().unwrap());
    let mut picker = Viewer(home.spawn(&["pref"], [fd(), fd(), fd()]));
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
        serde_json::from_slice(&fs::read(home.path("preferences.json")).unwrap()).unwrap();
    assert_eq!(saved["harness"], "codex");
    assert_eq!(saved["model"], "gpt-6.3-astra");
}
