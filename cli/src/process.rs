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

#[cfg(target_os = "macos")]
fn children(parent: i32) -> Vec<i32> {
    let mut pids = vec![0; 16];
    loop {
        let size = std::mem::size_of_val(pids.as_slice()) as i32;
        // SAFETY: the buffer is writable for size bytes. The return value counts PIDs.
        let count = unsafe { libc::proc_listchildpids(parent, pids.as_mut_ptr().cast(), size) };
        if count < pids.len() as i32 {
            pids.truncate(count.max(0) as usize);
            return pids;
        }
        pids.resize(pids.len() * 2, 0);
    }
}

#[cfg(target_os = "linux")]
fn children(parent: i32) -> Vec<i32> {
    // A harness can start a tool on any thread.
    std::fs::read_dir(format!("/proc/{parent}/task"))
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|thread| std::fs::read_to_string(thread.path().join("children")).ok())
        .flat_map(|line| {
            line.split_whitespace()
                .filter_map(|s| s.parse().ok())
                .collect::<Vec<_>>()
        })
        .collect()
}

#[derive(Default)]
pub(crate) struct Descendants(Vec<(i32, u64)>);

impl Descendants {
    // Snapshot before terminating the harness. Reparenting loses these edges.
    pub(crate) fn of(root: i32) -> Self {
        let mut tree = Self::default();
        let mut stack = vec![root];
        let mut seen = std::collections::HashSet::from([root]);
        while let Some(parent) = stack.pop() {
            for pid in children(parent) {
                if pid > 1
                    && seen.insert(pid)
                    && let Some((actual, start)) = info(pid)
                    && actual == parent
                {
                    stack.push(pid);
                    tree.0.push((pid, start));
                }
            }
        }
        tree
    }

    pub(crate) fn signal(&self, signal: i32) -> bool {
        let mut live = false;
        for &(pid, start) in self.0.iter().rev() {
            if info(pid).is_some_and(|(_, current)| current == start) {
                // SAFETY: only positive descendants whose original start time
                // still matches are targeted, even after the grace period.
                live |= unsafe { libc::kill(pid, signal) == 0 };
            }
        }
        live
    }
}
