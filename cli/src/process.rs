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

/// Unlike `info`, this also answers for a process of root, such as the `login` that a terminal on a
/// Mac starts its shell with.
#[cfg(target_os = "macos")]
fn parent(pid: i32) -> Option<i32> {
    let mut row = std::mem::MaybeUninit::<libc::proc_bsdshortinfo>::uninit();
    let size = size_of::<libc::proc_bsdshortinfo>() as i32;
    // SAFETY: PROC_PIDT_SHORTBSDINFO fills exactly this structure on success.
    let read = unsafe {
        libc::proc_pidinfo(
            pid,
            libc::PROC_PIDT_SHORTBSDINFO,
            0,
            row.as_mut_ptr().cast(),
            size,
        )
    };
    // SAFETY: the kernel returned the complete structure.
    (read == size).then(|| unsafe { row.assume_init() }.pbsi_ppid as i32)
}

#[cfg(target_os = "linux")]
fn parent(pid: i32) -> Option<i32> {
    info(pid).map(|(parent, _)| parent)
}

/// Whether a process is one of these workers or comes from one. A worker shell can create another
/// process group, so check parents all the way to init.
pub(crate) fn from_worker(pid: i32, workers: &[i32]) -> Result<bool> {
    if workers.is_empty() {
        return Ok(false);
    }
    // SAFETY: getpgid reads the group of the socket peer.
    let group = unsafe { libc::getpgid(pid) };
    ensure!(group > 0, "The process that asks has exited.");
    let mut next = pid;
    let mut found = workers.contains(&group);
    while next > 1 && !found {
        found = workers.contains(&next);
        next = parent(next).context("Could not verify the process that asks.")?;
    }
    Ok(found)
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

/// Fern runs Git in the folders of agents, for a moment and only to read.
fn own_git(pid: i32, name: &str) -> bool {
    name == "git" && info(pid).is_some_and(|(parent, _)| parent == std::process::id() as i32)
}

/// The name of a program whose current directory is in `dir`, such as a terminal's shell. Programs
/// of other users cannot be asked.
#[cfg(target_os = "macos")]
pub(crate) fn working_in(dir: &std::path::Path) -> Option<String> {
    use std::{ffi::CStr, mem::MaybeUninit, os::unix::ffi::OsStrExt};
    // SAFETY: without a buffer the call only counts the processes.
    let count = unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) };
    // More can start in the meantime.
    let mut pids = vec![0i32; count.max(0) as usize + 256];
    let size = size_of_val(pids.as_slice()) as i32;
    // SAFETY: the buffer is writable for size bytes. The return value counts PIDs.
    let count = unsafe { libc::proc_listallpids(pids.as_mut_ptr().cast(), size) };
    pids.truncate(count.max(0) as usize);
    pids.into_iter().find_map(|pid| {
        let mut row = MaybeUninit::<libc::proc_vnodepathinfo>::uninit();
        let size = size_of::<libc::proc_vnodepathinfo>() as i32;
        let flavor = libc::PROC_PIDVNODEPATHINFO;
        // SAFETY: PROC_PIDVNODEPATHINFO fills exactly this structure on success.
        let read = unsafe { libc::proc_pidinfo(pid, flavor, 0, row.as_mut_ptr().cast(), size) };
        if read != size {
            return None;
        }
        // SAFETY: the kernel returned the complete structure, and its path ends in a zero.
        let cwd =
            unsafe { CStr::from_ptr(row.assume_init_ref().pvi_cdir.vip_path.as_ptr().cast()) };
        if !std::path::Path::new(std::ffi::OsStr::from_bytes(cwd.to_bytes())).starts_with(dir) {
            return None;
        }
        let mut name = [0u8; 256];
        // SAFETY: the buffer is writable for its length. The return value counts bytes.
        let read = unsafe { libc::proc_name(pid, name.as_mut_ptr().cast(), name.len() as u32) };
        let name = String::from_utf8_lossy(&name[..read.max(0) as usize]).into_owned();
        (!own_git(pid, &name)).then_some(name)
    })
}

#[cfg(target_os = "linux")]
pub(crate) fn working_in(dir: &std::path::Path) -> Option<String> {
    let processes = std::fs::read_dir("/proc").into_iter().flatten().flatten();
    processes.map(|entry| entry.path()).find_map(|process| {
        let pid = process.file_name()?.to_str()?.parse().ok()?;
        let cwd = std::fs::read_link(process.join("cwd")).ok()?;
        if !cwd.starts_with(dir) {
            return None;
        }
        let name = std::fs::read_to_string(process.join("comm")).unwrap_or_default();
        let name = name.trim().to_owned();
        (!own_git(pid, &name)).then_some(name)
    })
}

/// What names one process for good: its pid and the time it started.
pub(crate) fn identity(pid: i32) -> Option<[i64; 2]> {
    Some([pid.into(), info(pid)?.1 as i64])
}

/// Ends a client that an earlier daemon started and left behind, with everything it started.
pub(crate) async fn end_leftover(identity: &serde_json::Value) {
    let (Some(pid), Some(started)) = (identity[0].as_i64(), identity[1].as_i64()) else {
        return;
    };
    let pid = pid as i32;
    let same = || info(pid).is_some_and(|(_, now)| now as i64 == started);
    if pid <= 1 || !same() {
        return;
    }
    let tools = Descendants::of(pid);
    // SAFETY: the start time shows that this is still the leader of the group Fern made for it.
    let group = |signal| unsafe { libc::kill(-pid, signal) == 0 };
    tools.signal(libc::SIGTERM);
    group(libc::SIGTERM);
    for _ in 0..60 {
        if !same() && !tools.signal(0) {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    tools.signal(libc::SIGKILL);
    if same() {
        group(libc::SIGKILL);
    }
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

#[cfg(test)]
mod tests {
    use super::*;

    /// Terminals on a Mac start each shell through `login`, which belongs to root. Init does too.
    #[test]
    fn a_parent_is_known_even_when_root_owns_the_process() {
        assert_eq!(parent(1), Some(0));
    }
}
