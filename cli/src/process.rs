//! Kernel process identity. A PID alone can name a different process after exit.
use anyhow::{Context, Result, ensure};
use std::collections::HashSet;

/// The process group of a client that Heldout starts for one answer. The client can start servers of its
/// own, so dropping this stops the whole group.
pub(crate) struct Group(i32);

impl Group {
    /// The child has to lead its group.
    pub(crate) fn of(child: &tokio::process::Child) -> Option<Self> {
        Some(Self(child.id()? as i32))
    }
}

impl Drop for Group {
    fn drop(&mut self) {
        if self.0 > 1 {
            // SAFETY: only the private group created for this client is targeted.
            unsafe { libc::kill(-self.0, libc::SIGKILL) };
        }
    }
}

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

/// Heldout runs Git in the folders of agents, for a moment and only to read.
fn own_git(pid: i32, name: &str) -> bool {
    name == "git" && info(pid).is_some_and(|(parent, _)| parent == std::process::id() as i32)
}

#[cfg(target_os = "macos")]
fn all() -> Vec<i32> {
    // SAFETY: without a buffer the call only counts the processes.
    let count = unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) };
    // More can start in the meantime.
    let mut pids = vec![0i32; count.max(0) as usize + 256];
    let size = size_of_val(pids.as_slice()) as i32;
    // SAFETY: the buffer is writable for size bytes. The return value counts PIDs.
    let count = unsafe { libc::proc_listallpids(pids.as_mut_ptr().cast(), size) };
    pids.truncate(count.max(0) as usize);
    pids
}

#[cfg(target_os = "linux")]
fn all() -> Vec<i32> {
    let processes = std::fs::read_dir("/proc").into_iter().flatten().flatten();
    processes
        .filter_map(|entry| entry.file_name().to_str()?.parse().ok())
        .collect()
}

/// The name of a program whose current directory is in `dir`, such as a terminal's shell. Programs
/// of other users cannot be asked.
#[cfg(target_os = "macos")]
pub(crate) fn working_in(dir: &std::path::Path) -> Option<String> {
    use std::{ffi::CStr, mem::MaybeUninit, os::unix::ffi::OsStrExt};
    all().into_iter().find_map(|pid| {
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
    all().into_iter().find_map(|pid| {
        let process = std::path::PathBuf::from(format!("/proc/{pid}"));
        let cwd = std::fs::read_link(process.join("cwd")).ok()?;
        if !cwd.starts_with(dir) {
            return None;
        }
        let name = std::fs::read_to_string(process.join("comm")).unwrap_or_default();
        let name = name.trim().to_owned();
        (!own_git(pid, &name)).then_some(name)
    })
}

/// What names an agent in the environment of its client and of everything that starts. A program keeps
/// it when its parent ends.
pub(crate) const OWNER: &str = "HELDOUT_OWNER";

/// Whether a process was started with this owner in its environment.
#[cfg(target_os = "macos")]
fn owned(pid: i32, owner: &str) -> bool {
    let mut name = [libc::CTL_KERN, libc::KERN_PROCARGS2, pid];
    let (mut size, none) = (0, std::ptr::null_mut());
    // SAFETY: without a buffer the call only says how much there can be.
    if unsafe { libc::sysctl(name.as_mut_ptr(), 3, none, &mut size, none, 0) } != 0 {
        return false;
    }
    let mut data = vec![0u8; size];
    let into = data.as_mut_ptr().cast();
    // SAFETY: the buffer is writable for size bytes. The kernel sets size to what it wrote.
    if unsafe { libc::sysctl(name.as_mut_ptr(), 3, into, &mut size, none, 0) } != 0 {
        return false;
    }
    data.truncate(size);
    // How many arguments, the file, zeros, the arguments and then the environment, which is left out
    // for programs of the system. Arguments prove nothing, anyone can name an owner there.
    let Some((count, data)) = data.split_first_chunk() else {
        return false;
    };
    let mut parts = data.split(|&b| b == 0);
    parts.next();
    parts
        .skip_while(|part| part.is_empty())
        .skip(i32::from_ne_bytes(*count) as usize)
        .any(|part| part == owner.as_bytes())
}

#[cfg(target_os = "linux")]
fn owned(pid: i32, owner: &str) -> bool {
    let environment = std::fs::read(format!("/proc/{pid}/environ")).unwrap_or_default();
    environment
        .split(|&b| b == 0)
        .any(|part| part == owner.as_bytes())
}

/// The file that a process of this user runs.
#[cfg(target_os = "macos")]
pub(crate) fn executable(pid: i32) -> Option<std::path::PathBuf> {
    use std::os::unix::ffi::OsStringExt;
    let mut path = vec![0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
    // SAFETY: the buffer is writable for its length. The return value counts bytes.
    let read = unsafe { libc::proc_pidpath(pid, path.as_mut_ptr().cast(), path.len() as u32) };
    path.truncate(usize::try_from(read).ok().filter(|&n| n > 0)?);
    Some(std::ffi::OsString::from_vec(path).into())
}

#[cfg(target_os = "linux")]
pub(crate) fn executable(pid: i32) -> Option<std::path::PathBuf> {
    std::fs::read_link(format!("/proc/{pid}/exe")).ok()
}

/// Whether a sandbox holds the process that this daemon is not in itself. A process passes its sandbox
/// on to everything it starts, and none can leave it, whoever its parent is by now.
pub(crate) fn sandboxed(pid: i32) -> bool {
    confined(pid) && !confined(std::process::id() as i32)
}

#[cfg(target_os = "macos")]
fn confined(pid: i32) -> bool {
    unsafe extern "C" {
        fn sandbox_check(
            pid: libc::pid_t,
            operation: *const libc::c_char,
            kind: libc::c_int,
            ...
        ) -> libc::c_int;
    }
    // SAFETY: without an operation the call only says whether the process has a sandbox. It also says
    // yes for a process that is gone.
    unsafe { sandbox_check(pid, std::ptr::null(), 0) != 0 }
}

/// Without root, every sandbox on Linux first has to give up new privileges for good.
#[cfg(target_os = "linux")]
fn confined(pid: i32) -> bool {
    let status = std::fs::read_to_string(format!("/proc/{pid}/status")).unwrap_or_default();
    let mut lines = status.lines();
    lines
        .find_map(|line| line.strip_prefix("NoNewPrivs:"))
        .map(str::trim)
        != Some("0")
}

/// What names one process for good: its pid and the time it started.
pub(crate) fn identity(pid: i32) -> Option<[i64; 2]> {
    Some([pid.into(), info(pid)?.1 as i64])
}

/// The pid of the process with this identity, while it runs.
pub(crate) fn still(identity: &serde_json::Value) -> Option<i32> {
    let (pid, started) = (identity[0].as_i64()? as i32, identity[1].as_i64()?);
    (pid > 1 && info(pid)?.1 as i64 == started).then_some(pid)
}

/// Ends a client that an earlier daemon started and left behind, with everything it started.
pub(crate) async fn end_leftover(identity: &serde_json::Value) {
    let Some(pid) = still(identity) else {
        return;
    };
    let same = || still(identity).is_some();
    let tools = Descendants::of(pid);
    // SAFETY: the start time shows that this is still the leader of the group Heldout made for it.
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

/// Ends the process that leads a session, with everything it started. It gets what Ctrl+C sends first,
/// because an interactive shell ignores a SIGTERM and would go on with its next command. `child` is the
/// leader, unless an earlier daemon started it.
pub(crate) async fn end_session(leader: i32, mut child: Option<&mut tokio::process::Child>) {
    use std::time::Duration;
    let mut all = Descendants::default();
    for (signal, wait) in [
        (libc::SIGINT, 2000),
        (libc::SIGTERM, 1000),
        (libc::SIGKILL, 500),
    ] {
        all.signal(signal);
        let end = tokio::time::Instant::now() + Duration::from_millis(wait);
        while tokio::time::Instant::now() < end {
            // An ended child counts as alive until somebody has asked for its status.
            if let Some(child) = &mut child {
                let _ = child.try_wait();
            }
            // What started in the meantime missed the signal.
            all.join(Descendants::of_session(leader), signal);
            if !all.signal(0) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    }
}

#[derive(Clone, Default)]
pub(crate) struct Descendants(Vec<(i32, u64)>);

impl Descendants {
    // Snapshot before terminating the harness. Reparenting loses these edges.
    pub(crate) fn of(root: i32) -> Self {
        Self::below(vec![root])
    }

    /// The process that leads a session, everything in the session and what that started. A process
    /// whose parent has ended is still in its session, also in a process group of its own.
    pub(crate) fn of_session(leader: i32) -> Self {
        // SAFETY: getsid only reads the session of a process.
        let member = |pid: &i32| *pid > 1 && unsafe { libc::getsid(*pid) } == leader;
        let mut roots: Vec<_> = all().into_iter().filter(member).collect();
        let named = roots.iter().filter_map(|&pid| Some((pid, info(pid)?.1)));
        let named: Vec<_> = named.collect();
        if !roots.contains(&leader) {
            roots.push(leader);
        }
        let mut tree = Self::below(roots);
        tree.0.extend(named);
        tree
    }

    fn below(roots: Vec<i32>) -> Self {
        let mut tree = Self::default();
        let mut seen = HashSet::<i32>::from_iter(roots.iter().copied());
        let mut stack = roots;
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

    /// The client of an agent, which leads a group that Heldout made for it. What it starts comes with
    /// [`grow`](Self::grow).
    pub(crate) fn led_by(client: i32) -> Self {
        Self(
            info(client)
                .map(|(_, start)| (client, start))
                .into_iter()
                .collect(),
        )
    }

    /// Adds what these processes started and what is in a group with one of them, because a program
    /// loses its parent when that ends, but not its group. With an `owner` it also adds what has that
    /// in its environment. Whatever has ended goes.
    pub(crate) fn grow(&mut self, owner: Option<&str>) {
        let me = std::process::id() as i32;
        // SAFETY: getpgid only reads the group of a process.
        let group = |pid| unsafe { libc::getpgid(pid) };
        let own = group(me);
        let mark = owner.map(|owner| format!("{OWNER}={owner}"));
        // An agent's shell can have started this daemon, which stays then.
        let others = all().into_iter().filter(|&pid| pid > 1 && pid != me);
        let rows: Vec<_> = others
            .filter_map(|pid| info(pid).map(|(parent, start)| (pid, start, parent, group(pid))))
            .collect();
        let known = std::mem::take(&mut self.0);
        let first = rows.iter().filter(|&&(pid, start, parent, _)| {
            // What this daemon starts shows its environment until it runs its own program.
            let marked = |mark: &String| parent != me && owned(pid, mark);
            known.contains(&(pid, start)) || mark.as_ref().is_some_and(marked)
        });
        let mut pids: HashSet<_> = first.map(|row| row.0).collect();
        let mut found = 0;
        while pids.len() > found {
            found = pids.len();
            let mine = rows.iter().filter(|row| pids.contains(&row.0));
            // The group of a process that has just ended reads as -1.
            let groups: HashSet<_> = mine
                .map(|row| row.3)
                .filter(|&id| id > 0 && id != own)
                .collect();
            let more = rows
                .iter()
                .filter(|row| pids.contains(&row.2) || groups.contains(&row.3));
            let more: Vec<_> = more.map(|row| row.0).collect();
            pids.extend(more);
        }
        let mine = rows.iter().filter(|row| pids.contains(&row.0));
        self.0 = mine.map(|row| (row.0, row.1)).collect();
    }

    #[cfg(test)]
    pub(crate) fn has(&self, pid: i32) -> bool {
        self.0.iter().any(|one| one.0 == pid)
    }

    /// Ends all of them, with what they start meanwhile.
    pub(crate) async fn end(mut self) {
        for (signal, wait) in [(libc::SIGTERM, 1500), (libc::SIGKILL, 500)] {
            self.signal(signal);
            let end = tokio::time::Instant::now() + std::time::Duration::from_millis(wait);
            while tokio::time::Instant::now() < end {
                if !self.signal(0) {
                    return;
                }
                tokio::time::sleep(std::time::Duration::from_millis(25)).await;
                let mut all = self.clone();
                all.grow(None);
                self.join(all, signal);
            }
        }
    }

    /// Adds the processes that are new, and signals them.
    pub(crate) fn join(&mut self, mut more: Self, signal: i32) {
        more.0.retain(|one| !self.0.contains(one));
        more.signal(signal);
        self.0.extend(more.0);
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

    #[tokio::test]
    async fn a_pid_that_another_process_has_by_now_is_left_alone() {
        let mut child = tokio::process::Command::new("/bin/sleep")
            .arg("30")
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let pid = child.id().unwrap() as i32;
        let mut earlier = Descendants(vec![(pid, info(pid).unwrap().1 - 1)]);
        earlier.clone().end().await;
        assert!(child.try_wait().unwrap().is_none());
        earlier.grow(None);
        assert!(earlier.0.is_empty());
    }

    /// Terminals on a Mac start each shell through `login`, which belongs to root. Init does too.
    #[test]
    fn a_parent_is_known_even_when_root_owns_the_process() {
        assert_eq!(parent(1), Some(0));
    }
}
