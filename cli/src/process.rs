//! Kernel process identity. A PID alone can name a different process after exit.
use anyhow::{Context, Result, ensure};

#[cfg(target_os = "macos")]
fn info(pid: i32) -> Option<(i32, u64)> {
    let mut row = std::mem::MaybeUninit::<libc::proc_bsdinfo>::uninit();
    let size = size_of::<libc::proc_bsdinfo>() as i32;
    // SAFETY: PROC_PIDTBSDINFO fills exactly this structure on success.
    let read = unsafe {
        libc::proc_pidinfo(
            pid,
            libc::PROC_PIDTBSDINFO,
            0,
            row.as_mut_ptr().cast(),
            size,
        )
    };
    if read != size {
        return None;
    }
    // SAFETY: the kernel returned the complete structure.
    let row = unsafe { row.assume_init() };
    Some((
        row.pbi_ppid as i32,
        row.pbi_start_tvsec * 1_000_000 + row.pbi_start_tvusec,
    ))
}

#[cfg(target_os = "linux")]
fn info(pid: i32) -> Option<(i32, u64)> {
    // Field 2 (comm) may contain spaces, parentheses and non-UTF8 bytes.
    let stat = std::fs::read(format!("/proc/{pid}/stat")).ok()?;
    let suffix = stat.rsplit(|&b| b == b')').next()?;
    let mut fields = std::str::from_utf8(suffix).ok()?.split_whitespace();
    let parent = fields.nth(1)?.parse().ok()?; // field 4
    let start = fields.nth(17)?.parse().ok()?; // field 22
    Some((parent, start))
}

/// Identify the same open relay across daemon restarts. A shell can create
/// another process group, so check parents all the way to init.
pub(crate) fn lead_session(pid: i32, workers: &[i32]) -> Result<String> {
    let (mut parent, start) = info(pid).context("Could not identify the lead relay process.")?;
    // SAFETY: getpgid reads the group of the socket peer.
    let group = unsafe { libc::getpgid(pid) };
    ensure!(group > 0, "The lead relay process exited.");
    let denied = "A worker or its shell cannot register as a lead. Use the worker's Fern tools.";
    ensure!(!workers.contains(&group) && !workers.contains(&pid), denied);
    if !workers.is_empty() {
        while parent > 1 {
            ensure!(!workers.contains(&parent), denied);
            parent = info(parent)
                .context("Could not verify the lead relay's parent process.")?
                .0;
        }
    }
    Ok(format!("{pid}-{start}"))
}
