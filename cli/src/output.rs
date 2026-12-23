//! What a command prints. Once nobody reads it, the command ends as other Unix programs do.
use std::io::{self, Write};

/// The standard output, whose closed reader ends this process by SIGPIPE. Rust ignores that signal,
/// and must for the daemon and for clients that quit, so only a failed print brings it back.
pub struct Stdout;

impl Write for Stdout {
    fn write(&mut self, text: &[u8]) -> io::Result<usize> {
        unread(io::stdout().write(text))
    }

    fn flush(&mut self) -> io::Result<()> {
        unread(io::stdout().flush())
    }
}

fn unread<T>(result: io::Result<T>) -> io::Result<T> {
    if matches!(&result, Err(error) if error.kind() == io::ErrorKind::BrokenPipe) {
        // SAFETY: both calls only take numbers, and no Rust code runs as a handler.
        unsafe {
            libc::signal(libc::SIGPIPE, libc::SIG_DFL);
            libc::raise(libc::SIGPIPE);
        }
    }
    result
}

/// Takes the place of the standard macro in every command, because that one panics.
#[macro_export]
macro_rules! println {
    ($($text:tt)*) => {{
        use std::io::Write as _;
        writeln!($crate::output::Stdout, $($text)*).expect("Could not print.")
    }};
}
