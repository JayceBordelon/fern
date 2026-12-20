//! Write to the terminal without blocking input or holding the shell's file flags.
use std::{
    ffi::OsStr,
    fs::{File, OpenOptions},
    io::{self, IsTerminal, Write},
    os::{
        fd::AsFd,
        unix::{
            ffi::OsStrExt,
            fs::{MetadataExt, OpenOptionsExt},
        },
    },
    time::Duration,
};
use tokio::io::AsyncWriteExt;

const RESTORE: &[u8] = b"\x1b[?1006l\x1b[?1000l\x1b[0m\x1b[?25h\x1b[?1049l";

pub(super) struct Screen {
    terminal: Option<File>,
    raw: bool,
}

fn independent_terminal() -> io::Result<File> {
    // dup would share O_NONBLOCK with the shell. Reopen the same device
    // and verify its identity before sending it any bytes.
    let stdout = io::stdout();
    let path = rustix::termios::ttyname(&stdout, Vec::new())?;
    let original = File::from(stdout.as_fd().try_clone_to_owned()?).metadata()?;
    let file = OpenOptions::new()
        .write(true)
        .custom_flags(libc::O_NONBLOCK | libc::O_NOCTTY | libc::O_NOFOLLOW)
        .open(OsStr::from_bytes(path.to_bytes()))?;
    let actual = file.metadata()?;
    if !file.is_terminal() || (original.dev(), original.ino()) != (actual.dev(), actual.ino()) {
        return Err(io::Error::other("terminal device changed"));
    }
    Ok(file)
}

impl Screen {
    pub(super) fn open(raw: bool) -> io::Result<Self> {
        let terminal = if io::stdout().is_terminal() {
            independent_terminal().ok()
        } else {
            None
        };
        if raw {
            crossterm::terminal::enable_raw_mode()?;
        }
        Ok(Self { terminal, raw })
    }

    pub(super) async fn write(&self, mut bytes: &[u8]) -> io::Result<()> {
        let Some(mut file) = self.terminal.as_ref() else {
            let mut out = tokio::io::stdout();
            out.write_all(bytes).await?;
            return out.flush().await;
        };
        while !bytes.is_empty() {
            match file.write(bytes) {
                Ok(0) => return Err(io::ErrorKind::WriteZero.into()),
                Ok(n) => bytes = &bytes[n..],
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                // A short timer works on terminal drivers without readiness notifications.
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                    tokio::time::sleep(Duration::from_millis(4)).await
                }
                Err(e) => return Err(e),
            }
        }
        Ok(())
    }
}

impl Drop for Screen {
    fn drop(&mut self) {
        if self.raw {
            let _ = crossterm::terminal::disable_raw_mode();
        }
        if let Some(mut file) = self.terminal.as_ref() {
            let _ = file.write_all(RESTORE);
        } else {
            let mut stdout = io::stdout().lock();
            let _ = stdout.write_all(RESTORE);
            let _ = stdout.flush();
        }
    }
}
