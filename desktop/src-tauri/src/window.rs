//! One window for each Heldout folder. A second launch hands its workspace over and ends.
use rustix::fs::{FlockOperation, flock};
use std::{
    ffi::OsStr,
    fs::{self, DirBuilder, File},
    io::{self, ErrorKind, Read, Write},
    net::Shutdown,
    os::unix::{
        ffi::OsStrExt,
        fs::DirBuilderExt,
        net::{UnixListener, UnixStream},
    },
    path::{Path, PathBuf},
    thread,
    time::Duration,
};

const SILENT: &str =
    "Heldout is already running, but its window does not respond. Quit Heldout and start it again.";
const LIMIT: Duration = Duration::from_secs(5);

/// The right to open the window, held until the process ends, however it ends.
pub struct Only {
    _lock: File,
    launches: UnixListener,
}

/// None if another process has the window. That one comes forward and gets `workspace`.
pub fn claim(home: &Path, workspace: Option<&Path>) -> Result<Option<Only>, String> {
    let dir = home.join("ipc");
    let failed = |error: io::Error| format!("Could not open {}. {error}", dir.display());
    DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&dir)
        .map_err(failed)?;
    let socket = dir.join("window.sock");
    // Another process can still be starting or already be quitting.
    for _ in 0..40 {
        if let Some(only) = own(&dir, &socket).map_err(failed)? {
            return Ok(Some(only));
        }
        if let Ok(window) = UnixStream::connect(&socket) {
            match hand_over(window, workspace) {
                Ok(()) => return Ok(None),
                Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => break,
                // It ended before it answered. The window can be free now.
                Err(_) => {}
            }
        }
        thread::sleep(Duration::from_millis(50));
    }
    Err(SILENT.into())
}

fn own(dir: &Path, socket: &Path) -> io::Result<Option<Only>> {
    let lock = File::create(dir.join("window.lock"))?;
    if flock(&lock, FlockOperation::NonBlockingLockExclusive).is_err() {
        return Ok(None);
    }
    // Whoever left this socket is gone, because the lock was free.
    let _ = fs::remove_file(socket);
    Ok(Some(Only {
        _lock: lock,
        launches: UnixListener::bind(socket)?,
    }))
}

fn hand_over(mut window: UnixStream, workspace: Option<&Path>) -> io::Result<()> {
    window.set_read_timeout(Some(LIMIT))?;
    window.write_all(workspace.map_or(b"", |path| path.as_os_str().as_bytes()))?;
    window.shutdown(Shutdown::Write)?;
    window.read_exact(&mut [0])
}

impl Only {
    /// Calls `launched` with the workspace of every later launch.
    pub fn listen(self, launched: impl Fn(Option<PathBuf>) + Send + 'static) {
        thread::spawn(move || {
            // The whole of it moves here, with the lock.
            let only = self;
            for mut launch in only.launches.incoming().flatten() {
                let mut path = Vec::new();
                let read = launch
                    .set_read_timeout(Some(LIMIT))
                    .and_then(|()| (&launch).take(8192).read_to_end(&mut path));
                if read.is_ok() {
                    launched((!path.is_empty()).then(|| OsStr::from_bytes(&path).into()));
                    let _ = launch.write_all(b".");
                }
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    #[test]
    fn a_second_launch_hands_its_workspace_to_the_open_window() {
        let home = tempfile::tempdir().unwrap();
        let (tx, launches) = mpsc::channel();
        let first = claim(home.path(), None).unwrap().unwrap();
        let elsewhere = tempfile::tempdir().unwrap();
        assert!(claim(elsewhere.path(), None).unwrap().is_some());
        // The first process still starts when the second one comes.
        let second = thread::spawn({
            let home = home.path().to_owned();
            move || {
                claim(&home, Some(Path::new("/my atlas")))
                    .unwrap()
                    .is_none()
            }
        });
        first.listen(move |workspace| tx.send(workspace).unwrap());
        assert!(second.join().unwrap());
        assert_eq!(launches.recv().unwrap(), Some("/my atlas".into()));
        assert!(claim(home.path(), None).unwrap().is_none());
        assert_eq!(launches.recv().unwrap(), None);
    }

    #[test]
    fn a_launch_gets_the_window_of_a_process_that_ends_before_it_answers() {
        let home = tempfile::tempdir().unwrap();
        let first = claim(home.path(), None).unwrap().unwrap();
        let next = thread::spawn({
            let home = home.path().to_owned();
            move || claim(&home, None).map(|only| only.is_some())
        });
        let launch = first.launches.accept().unwrap();
        drop((launch, first));
        assert_eq!(next.join().unwrap(), Ok(true));
    }

    #[test]
    fn a_socket_left_by_a_crash_does_not_stop_the_next_launch() {
        let home = tempfile::tempdir().unwrap();
        drop(claim(home.path(), None).unwrap().unwrap());
        assert!(home.path().join("ipc/window.sock").exists());
        assert!(claim(home.path(), None).unwrap().is_some());
    }
}
