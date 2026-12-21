//! One controlling terminal per desktop console.
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    fs::File,
    io::{self, ErrorKind, PipeReader, PipeWriter, Read, Write},
    os::{
        fd::{AsRawFd, FromRawFd},
        unix::process::{CommandExt, ExitStatusExt},
    },
    process::{Child, Command, ExitStatus},
    ptr,
    sync::{Arc, Mutex, Weak},
    thread,
};

const LIMIT: usize = 128 * 1024;
const GONE: &str = "Terminal closed.";

#[derive(Default)]
pub struct Console(Mutex<Option<Session>>);

struct Session {
    key: u64,
    terminal: Weak<Terminal>,
    wake: PipeWriter,
    stopped: std::sync::mpsc::Receiver<()>,
}

struct Terminal {
    master: File,
    pending: Mutex<VecDeque<u8>>,
}

impl Console {
    pub fn open(
        &self,
        key: u64,
        command: Command,
        cols: u16,
        rows: u16,
        emit: impl Fn(Value) + Send + 'static,
    ) -> Result<(), String> {
        let mut current = self.0.lock().map_err(|_| GONE)?;
        let (reader, wake) = io::pipe().map_err(|e| e.to_string())?;
        let (master, mut child) = spawn(command, cols, rows).map_err(|e| e.to_string())?;
        let terminal = Arc::new(Terminal {
            master,
            pending: Mutex::default(),
        });
        let (done, stopped) = std::sync::mpsc::channel();
        let session = Session {
            key,
            terminal: Arc::downgrade(&terminal),
            wake,
            stopped,
        };
        thread::Builder::new()
            .spawn(move || {
                let status = terminal
                    .drive(reader, &mut child, |bytes| {
                        emit(json!({"key":key,"type":"output","bytes":bytes}));
                    })
                    .or_else(|_| child.stop());
                drop(terminal);
                let _ = done.send(());
                let code = status.map_or(1, |s| {
                    s.code().unwrap_or_else(|| 128 + s.signal().unwrap_or(0))
                });
                emit(json!({"key":key,"type":"exit","code":code}));
            })
            .map_err(|e| e.to_string())?;
        // Dropping the previous writer wakes its poll loop even under backpressure.
        *current = Some(session);
        Ok(())
    }

    fn with_session(
        &self,
        key: u64,
        f: impl FnOnce(&Terminal, &mut PipeWriter) -> io::Result<()>,
    ) -> Result<(), String> {
        let mut current = self.0.lock().map_err(|_| GONE)?;
        let session = current.as_mut().filter(|s| s.key == key).ok_or(GONE)?;
        let terminal = session.terminal.upgrade().ok_or(GONE)?;
        f(&terminal, &mut session.wake).map_err(|e| e.to_string())
    }

    pub fn input(&self, key: u64, data: String) -> Result<(), String> {
        self.with_session(key, |terminal, wake| {
            let mut pending = terminal.pending.lock().unwrap();
            if data.len() > LIMIT - pending.len() {
                return Err(io::Error::other("Too much terminal input."));
            }
            // At most one wake byte is outstanding, regardless of paste size.
            if pending.is_empty() && !data.is_empty() {
                wake.write_all(&[1])?;
            }
            pending.extend(data.as_bytes());
            Ok(())
        })
    }

    pub fn resize(&self, key: u64, cols: u16, rows: u16) -> Result<(), String> {
        self.with_session(key, |terminal, _| size(&terminal.master, cols, rows))
    }

    pub fn shutdown(&self) {
        let session = self.0.lock().unwrap_or_else(|e| e.into_inner()).take();
        if let Some(session) = session {
            drop(session.wake);
            let _ = session
                .stopped
                .recv_timeout(std::time::Duration::from_millis(500));
        }
    }

    pub fn close(&self, key: u64) -> Result<(), String> {
        let mut current = self.0.lock().map_err(|_| GONE)?;
        if current.as_ref().is_some_and(|s| s.key == key) {
            *current = None;
        }
        Ok(())
    }
}

fn size(master: &File, cols: u16, rows: u16) -> io::Result<()> {
    if cols == 0 || rows == 0 {
        return Err(io::Error::other("Invalid terminal size."));
    }
    let size = libc::winsize {
        ws_row: rows,
        ws_col: cols,
        ws_xpixel: 0,
        ws_ypixel: 0,
    };
    // SAFETY: TIOCSWINSZ reads one winsize from the supplied pointer.
    if unsafe { libc::ioctl(master.as_raw_fd(), libc::TIOCSWINSZ, &size) } < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

fn spawn(mut command: Command, cols: u16, rows: u16) -> io::Result<(File, Group)> {
    let (mut master, mut slave) = (-1, -1);
    // SAFETY: openpty returns two owned descriptors on success. Optional arguments are null.
    let (master, slave) = unsafe {
        if libc::openpty(
            &mut master,
            &mut slave,
            ptr::null_mut(),
            ptr::null_mut(),
            ptr::null_mut(),
        ) < 0
        {
            return Err(io::Error::last_os_error());
        }
        (File::from_raw_fd(master), File::from_raw_fd(slave))
    };
    // SAFETY: both files are live. Only the parent's end should be nonblocking.
    unsafe {
        for fd in [master.as_raw_fd(), slave.as_raw_fd()] {
            if libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) < 0 {
                return Err(io::Error::last_os_error());
            }
        }
        if libc::fcntl(master.as_raw_fd(), libc::F_SETFL, libc::O_NONBLOCK) < 0 {
            return Err(io::Error::last_os_error());
        }
    }
    size(&master, cols, rows)?;
    command
        .stdin(slave.try_clone()?)
        .stdout(slave.try_clone()?)
        .stderr(slave);
    // SAFETY: stdio is already installed. Only make the two system calls and
    // capture errno in the forked child, without allocating or taking locks.
    unsafe {
        command.pre_exec(|| {
            if libc::setsid() < 0 || libc::ioctl(libc::STDIN_FILENO, libc::TIOCSCTTY as _, 0) < 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    Ok((master, Group(command.spawn()?)))
}

// Keep signalling and reaping with one owner, even if the I/O thread fails to start.
struct Group(Child);

impl Group {
    fn stop(&mut self) -> io::Result<ExitStatus> {
        if let Some(status) = self.0.try_wait()? {
            return Ok(status);
        }
        // SAFETY: setsid made this unreaped child the leader of a private group.
        if unsafe { libc::killpg(self.0.id() as libc::pid_t, libc::SIGKILL) } < 0 {
            self.0.kill()?;
        }
        self.0.wait()
    }
}

impl Drop for Group {
    fn drop(&mut self) {
        let _ = self.stop();
    }
}

fn retry(error: &io::Error) -> bool {
    matches!(error.kind(), ErrorKind::Interrupted | ErrorKind::WouldBlock)
}

impl Terminal {
    fn drive(
        &self,
        mut wake: PipeReader,
        child: &mut Group,
        output: impl Fn(&[u8]),
    ) -> io::Result<ExitStatus> {
        let mut buf = [0; 8192];
        let mut fds = [wake.as_raw_fd(), self.master.as_raw_fd()].map(|fd| libc::pollfd {
            fd,
            events: libc::POLLIN,
            revents: 0,
        });
        loop {
            // A descendant may hold the slave open. Once the child exits, drain
            // any available bytes without waiting for another hangup.
            let status = child.0.try_wait()?;
            let timeout = if status.is_some() { 0 } else { 100 };
            // SAFETY: both poll entries are initialized and borrowed for this call.
            let ready = unsafe { libc::poll(fds.as_mut_ptr(), 2, timeout) };
            if ready < 0 {
                let error = io::Error::last_os_error();
                if error.kind() == ErrorKind::Interrupted {
                    continue;
                }
                return Err(error);
            }
            let [control, tty] = &mut fds;
            if control.revents & libc::POLLHUP != 0 {
                return child.stop();
            }
            if tty.revents & (libc::POLLIN | libc::POLLHUP | libc::POLLERR) != 0 {
                match (&self.master).read(&mut buf) {
                    Ok(0) => tty.fd = -1,
                    Ok(n) => output(&buf[..n]),
                    // Linux reports EIO on hangup where macOS returns EOF.
                    Err(e) if e.raw_os_error() == Some(libc::EIO) => tty.fd = -1,
                    Err(e) if retry(&e) => {}
                    Err(e) => return Err(e),
                }
            } else if let Some(status) = status {
                return Ok(status);
            }
            if control.revents & libc::POLLIN != 0 {
                wake.read_exact(&mut [0])?;
                tty.events |= libc::POLLOUT;
            }
            if tty.fd >= 0 && tty.revents & libc::POLLOUT != 0 {
                let mut pending = self.pending.lock().unwrap();
                match (&self.master).write(pending.as_slices().0) {
                    Ok(0) => return Err(ErrorKind::WriteZero.into()),
                    Ok(n) => drop(pending.drain(..n)),
                    Err(e) if retry(&e) => {}
                    Err(e) if e.raw_os_error() == Some(libc::EIO) => tty.events = libc::POLLIN,
                    Err(e) => return Err(e),
                }
                if pending.is_empty() {
                    tty.events &= !libc::POLLOUT;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        sync::mpsc::{self, Receiver},
        time::Duration,
    };

    fn open(console: &Console, key: u64, program: &str, arg: &str) -> Receiver<Value> {
        let (tx, rx) = mpsc::channel();
        let mut command = Command::new(program);
        command.env_clear().arg(arg);
        console
            .open(key, command, 80, 24, move |event| {
                let _ = tx.send(event);
            })
            .unwrap();
        rx
    }

    fn finish(rx: Receiver<Value>, key: u64, code: i32) -> Vec<u8> {
        let mut output = Vec::new();
        loop {
            let mut event = rx.recv_timeout(Duration::from_secs(5)).unwrap();
            assert_eq!(event["key"], key);
            if event["type"] == "exit" {
                assert_eq!(event["code"], code);
                assert!(matches!(
                    rx.recv_timeout(Duration::from_secs(1)),
                    Err(mpsc::RecvTimeoutError::Disconnected)
                ));
                return output;
            }
            assert_eq!(event["type"], "output");
            output.extend(serde_json::from_value::<Vec<u8>>(event["bytes"].take()).unwrap());
        }
    }

    #[test]
    fn send_echo_and_exit() {
        let console = Console::default();
        let rx = open(&console, 1, "/bin/cat", "/dev/tty");
        let missing = Command::new("/dev/null/missing");
        assert!(console.open(2, missing, 80, 24, |_| {}).is_err());
        assert!(console.input(1, "x".repeat(LIMIT + 1)).is_err());
        console.input(1, "hello\n".into()).unwrap();
        console.input(1, "\x04".into()).unwrap();
        // macOS also echoes and erases ^D between the line echo and cat's reply.
        let bytes = finish(rx, 1, 0);
        assert_eq!(bytes.windows(7).filter(|s| *s == b"hello\r\n").count(), 2);
        assert!(console.input(1, "x".into()).is_err());
    }

    #[test]
    fn shutdown_reaps_an_active_console() {
        let console = Console::default();
        let rx = open(&console, 1, "/bin/sleep", "30");
        console.shutdown();
        assert!(console.input(1, "x".into()).is_err());
        finish(rx, 1, 128 + libc::SIGKILL);
        console.shutdown();
    }

    #[test]
    fn drains_raw_bytes_before_exit() {
        let console = Console::default();
        let rx = open(&console, 1, "/usr/bin/printf", r"\377\000\101");
        assert_eq!(finish(rx, 1, 0), [255, 0, b'A']);
    }

    #[test]
    fn replace_resize_and_close() {
        let console = Console::default();
        let old = open(&console, 1, "/bin/sleep", "30");
        console.input(1, "x".repeat(LIMIT)).unwrap();
        let current = open(&console, 2, "/bin/cat", "/dev/tty");
        finish(old, 1, 128 + libc::SIGKILL);
        console.close(1).unwrap();
        assert!(console.resize(1, 90, 30).is_err());
        assert!(console.input(1, "x".into()).is_err());
        let check_size = |cols, rows| {
            console
                .with_session(2, |terminal, _| {
                    let fd = terminal.master.as_raw_fd();
                    let mut size = std::mem::MaybeUninit::<libc::winsize>::uninit();
                    // SAFETY: TIOCGWINSZ fills size on success.
                    unsafe {
                        assert_eq!(libc::ioctl(fd, libc::TIOCGWINSZ, size.as_mut_ptr()), 0);
                        let size = size.assume_init();
                        assert_eq!((size.ws_col, size.ws_row), (cols, rows));
                    }
                    Ok(())
                })
                .unwrap();
        };
        check_size(80, 24);
        console.resize(2, 90, 30).unwrap();
        check_size(90, 30);
        console.close(2).unwrap();
        finish(current, 2, 128 + libc::SIGKILL);
    }
}
