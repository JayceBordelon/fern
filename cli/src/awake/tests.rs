use super::*;
use std::{os::unix::fs::PermissionsExt, path::Path};

const NONE: Work = Work {
    lead: false,
    agents: 0,
};
const LEAD: Work = Work { lead: true, ..NONE };
fn agents(agents: usize) -> Work {
    Work { agents, ..NONE }
}

/// A Mac with an open lid, whose service has turned sleep off.
fn ready() -> Power {
    Power {
        closed: Some(false),
        sleepless: true,
        ..Power::default()
    }
}

const SHUT: (&str, &str) = ("  \"AppleClamshellState\" = Yes\n", "Yes");

fn mac((lid, causes): (&str, &str), off: &str, source: &str, charge: u8, level: u8) -> Power {
    let state = match source {
        "AC" => "charging; (no estimate)",
        _ => "discharging; 1:39 remaining",
    };
    Power::mac(&format!(
        "  \"SleepDisabled\" = {off}\n  \"AppleClamshellCausesSleep\" = {causes}\n{lid}\
        Now drawing from '{source} Power'\n -InternalBattery-0 (id=36634723)\t{charge}%; {state} present: true\n\
        com.apple.system.thermalpressurelevel {level}\n"
    ))
}

fn service(dir: &Path) -> Service {
    Service {
        root: dir.into(),
        dialog: dir.join("dialog"),
        pmset: dir.join("display"),
        lease: dir.join("a <lease> & more"),
    }
}

fn program(path: &Path, text: &str) {
    fs::write(path, format!("#!/bin/sh\n{text}\n")).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
}

fn age(service: &Service) -> Option<u64> {
    let at = fs::metadata(&service.lease).ok()?.modified().unwrap();
    Some(at.elapsed().unwrap().as_secs())
}

#[test]
fn the_power_report_of_each_system_is_understood() {
    let open = ("  \"AppleClamshellState\" = No\n", "Yes");
    let power = |closed, battery, charger, hot, sleepless| Power {
        closed,
        battery,
        charger,
        hot,
        sleepless,
    };
    for (name, seen, expected) in [
        (
            "closed beside another display",
            mac((SHUT.0, "No"), "No", "AC", 8, 0),
            power(Some(false), Some(8), true, false, false),
        ),
        (
            "closed on battery",
            mac(SHUT, "Yes", "Battery", 20, 0),
            power(Some(true), Some(20), false, false, true),
        ),
        (
            "open on a charger",
            mac(open, "No", "AC", 8, 1),
            power(Some(false), Some(8), true, false, false),
        ),
        (
            "serious heat",
            mac(open, "No", "AC", 8, 2),
            power(Some(false), Some(8), true, true, false),
        ),
        (
            "no lid",
            mac(("", ""), "No", "AC", 8, 0),
            power(None, Some(8), true, false, false),
        ),
        (
            "no answer",
            Power::mac(""),
            power(None, None, true, false, false),
        ),
        (
            "Linux, closed on battery",
            Power::linux("state:      closed\nDischarging\n7\n"),
            power(Some(true), Some(7), false, false, false),
        ),
        (
            "Linux on a charger",
            Power::linux("state:      open\nCharging\n8\n"),
            power(Some(false), Some(8), true, false, false),
        ),
        (
            "Linux without a lid",
            Power::linux(""),
            power(None, None, true, false, false),
        ),
    ] {
        assert_eq!(seen, expected, "{name}");
    }
}

#[test]
fn each_system_gets_its_own_command() {
    let me = std::process::id();
    let inhibit = |what: &str| {
        format!(
            r#""systemd-inhibit" "--what={what}" "--who=Heldout" "--why=Agents are working" "--mode=block" "cat""#
        )
    };
    for (mac, mode, expected) in [
        (
            true,
            Mode::Closed,
            format!(r#""/usr/bin/caffeinate" "-i" "-w" "{me}""#),
        ),
        (false, Mode::Open, inhibit("idle:sleep")),
        (false, Mode::Closed, inhibit("idle:sleep:handle-lid-switch")),
    ] {
        assert_eq!(format!("{:?}", holder(mac, mode).as_std()), expected);
    }
}

/// One keeper follows a day of work. Each row is one look.
#[tokio::test]
async fn the_computer_stays_awake_exactly_while_something_works() {
    let dir = tempfile::tempdir().unwrap();
    let mut keeper = Keeper::new(service(dir.path()), |_| Command::new("cat"));
    let dark = dir.path().join("dark");
    program(
        &keeper.service.pmset,
        &format!("echo $1 >> '{}'", dark.display()),
    );
    let shut = || Power {
        closed: Some(true),
        ..ready()
    };
    let battery = |n| Some(n);
    use Mode::{Closed, Off, Open};
    // macOS says "charging" for every number here. Only the next one shows whether that is true.
    let weak = |charge| mac(SHUT, "Yes", "AC", charge, 0);
    let awake = "Awake, also with the lid closed";
    let weak_charger = [
        ("a weak charger", weak(22), Closed, awake, false),
        (
            "falling, but over the limit",
            weak(21),
            Closed,
            awake,
            false,
        ),
        (
            "falling to the limit",
            weak(20),
            Off,
            "Not kept awake: battery at 20 percent.",
            true,
        ),
        (
            "the same number",
            weak(20),
            Off,
            "Not kept awake: battery at 20 percent.",
            false,
        ),
        (
            "falling on",
            weak(8),
            Off,
            "Not kept awake: battery at 8 percent.",
            false,
        ),
        ("rising", weak(9), Closed, awake, false),
        (
            "the same number after a rise",
            weak(9),
            Closed,
            awake,
            false,
        ),
        (
            "no charger",
            mac(SHUT, "Yes", "Battery", 9, 0),
            Off,
            "Not kept awake: battery at 9 percent.",
            true,
        ),
        ("connected again", weak(9), Closed, awake, false),
        (
            "falling again",
            weak(8),
            Off,
            "Not kept awake: battery at 8 percent.",
            true,
        ),
        ("full", weak(100), Closed, awake, false),
        ("still full", weak(100), Closed, awake, false),
    ]
    .map(|(name, power, held, state, noted)| (name, Closed, agents(1), power, held, state, noted));
    let mut failed = Vec::new();
    for (name, mode, work, power, held, state, noted) in [
        (
            "nothing runs",
            Open,
            NONE,
            ready(),
            Off,
            "Nothing is running.",
            false,
        ),
        (
            "a turn starts",
            Open,
            LEAD,
            ready(),
            Open,
            "Awake: Orchestrator working.",
            false,
        ),
        (
            "an agent joins",
            Open,
            Work {
                lead: true,
                agents: 1,
            },
            ready(),
            Open,
            "Awake: Orchestrator and 1 agent working.",
            false,
        ),
        (
            "only agents are left",
            Open,
            agents(3),
            ready(),
            Open,
            "Awake: 3 agents working.",
            false,
        ),
        (
            "a pause between turns",
            Open,
            NONE,
            ready(),
            Open,
            "Awake: 3 agents working.",
            false,
        ),
        (
            "the work is over, or waits for the user",
            Open,
            NONE,
            ready(),
            Off,
            "Nothing is running.",
            false,
        ),
        ("turned off", Off, agents(1), ready(), Off, "Off.", false),
        (
            "the service has not acted yet",
            Closed,
            agents(1),
            Power {
                sleepless: false,
                ..ready()
            },
            Closed,
            // Only the Mac needs the service.
            if MAC {
                "Awake: 1 agent working."
            } else {
                "Awake, also with the lid closed: 1 agent working."
            },
            false,
        ),
        (
            "ready for a closed lid",
            Closed,
            agents(1),
            ready(),
            Closed,
            "Awake, also with the lid closed: 1 agent working.",
            false,
        ),
        (
            "21 percent",
            Closed,
            agents(1),
            Power {
                battery: battery(21),
                ..shut()
            },
            Closed,
            "Awake, also with the lid closed",
            false,
        ),
        (
            "20 percent",
            Closed,
            agents(1),
            Power {
                battery: battery(20),
                ..shut()
            },
            Off,
            "Not kept awake: battery at 20 percent.",
            true,
        ),
        (
            "still 20 percent",
            Closed,
            agents(1),
            Power {
                battery: battery(20),
                ..shut()
            },
            Off,
            "Not kept awake: battery at 20 percent.",
            false,
        ),
        (
            "the lid opens",
            Closed,
            agents(1),
            Power {
                battery: battery(20),
                ..ready()
            },
            Open,
            "Awake until the lid closes: 1 agent working. Reason: battery at 20 percent.",
            false,
        ),
        (
            "the charger is back",
            Closed,
            agents(1),
            Power {
                battery: battery(20),
                charger: true,
                ..shut()
            },
            Closed,
            "Awake, also with the lid closed",
            false,
        ),
        (
            "heat",
            Closed,
            agents(1),
            Power {
                hot: true,
                ..shut()
            },
            Off,
            "Not kept awake: the system reports serious thermal pressure.",
            true,
        ),
        (
            "no lid",
            Closed,
            agents(1),
            Power {
                closed: None,
                ..ready()
            },
            Open,
            "Awake until the lid closes: 1 agent working. Reason: the state of the lid is unknown.",
            false,
        ),
        (
            "back to the open lid",
            Open,
            agents(1),
            ready(),
            Open,
            "Awake: 1 agent working.",
            false,
        ),
    ]
    .into_iter()
    .chain(weak_charger)
    {
        let (said, note) = keeper.step(mode, work, async || power).await;
        let now = keeper.holder.as_ref().map_or(Off, |holder| holder.mode);
        let leased = MAC && age(&keeper.service).is_some_and(|age| age < 60);
        if now != held
            || leased != (MAC && held == Closed)
            || !said.starts_with(state)
            || note.is_some() != noted
        {
            failed.push(format!(
                "{name}: {now:?}, lease {leased}, {said:?}, {note:?}"
            ));
        }
    }
    assert!(failed.is_empty(), "{failed:#?}");
    // The display went dark each time the lid was closed, and not at every look after that.
    let dimmed = "displaysleepnow\n".repeat(if MAC { 3 } else { 0 });
    while fs::read_to_string(&dark).unwrap_or_default() != dimmed {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    // The daemon stops.
    let pid = keeper.holder.as_ref().unwrap().child.id().unwrap() as i32;
    drop(keeper);
    // SAFETY: signal 0 only asks whether the process still exists.
    while unsafe { libc::kill(pid, 0) } == 0 {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

#[tokio::test]
async fn a_refused_assertion_falls_back_and_says_why() {
    fn refuse(mode: Mode) -> Command {
        let mut command = Command::new("/bin/sh");
        let script = "echo \"Access denied for $0\" >&2; exit 1";
        command.args(["-c", script, mode.name()]);
        command
    }
    let lid: fn(Mode) -> Command = |mode| match mode {
        Mode::Closed => refuse(mode),
        _ => Command::new("cat"),
    };
    for (command, held, state) in [
        (
            lid,
            Some(Mode::Open),
            "Awake until the lid closes: 1 agent working. Reason: /bin/sh: Access denied for closed.",
        ),
        (
            refuse,
            None,
            "Not kept awake: /bin/sh: Access denied for open.",
        ),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let mut keeper = Keeper::new(service(dir.path()), command);
        // The second look asks for nothing again.
        for _ in 0..2 {
            let (said, _) = keeper.step(Mode::Closed, agents(1), async || ready()).await;
            assert_eq!(said, state);
            assert_eq!(keeper.holder.as_ref().map(|holder| holder.mode), held);
        }
        assert!(age(&keeper.service).is_none_or(|age| age > 60), "{state}");
    }
}

#[test]
fn an_unknown_setting_is_the_default_and_a_missing_service_leaves_the_lid_alone() {
    let dir = tempfile::tempdir().unwrap();
    let service = service(dir.path());
    let missing = if MAC { Mode::Open } else { Mode::Closed };
    for (stored, expected, noted) in [
        (None, Mode::Open, false),
        (Some("sometimes"), Mode::Open, false),
        (Some("off"), Mode::Off, false),
        (Some("closed"), missing, MAC),
    ] {
        if let Some(name) = stored {
            workspace::configure("awake", name.into()).unwrap();
        }
        let (mode, note) = setting(&service);
        assert_eq!((mode, note.is_some()), (expected, noted), "{stored:?}");
    }
}

/// The real service program and the real installation, with stand-ins for what only root can do. These
/// take seconds, because macOS checks every new program once.
#[cfg(target_os = "macos")]
mod service {
    use super::*;
    use std::{env, os::unix::fs::symlink, process::Child as Process};

    struct Root {
        dir: tempfile::TempDir,
        service: Service,
    }

    impl Root {
        fn new() -> Self {
            let dir = tempfile::tempdir().unwrap();
            let bin = dir.path().join("bin");
            fs::create_dir(&bin).unwrap();
            fs::create_dir_all(dir.path().join("Library/LaunchDaemons")).unwrap();
            let state = dir.path().display();
            // Writes what the setting is, and every call that changes something.
            program(
                &bin.join("pmset"),
                &format!(
                    r#"cd '{state}'
case "$*" in
  -g) echo " SleepDisabled		$(cat disabled)" ;;
  "-a disablesleep "?) echo "$3" > disabled; echo "$*" >> calls
    [ "$3" = 0 ] || [ ! -e interrupt ] || kill -TERM $PPID ;;
  *) echo "$*" >> calls ;;
esac"#
                ),
            );
            program(&bin.join("ioreg"), &format!("cat '{state}/lid'"));
            program(
                &bin.join("launchctl"),
                &format!("echo \"$*\" >> '{state}/launchd'\n[ \"$1\" != print ] || exit 113"),
            );
            program(
                &bin.join("date"),
                &format!("echo $(($(/bin/date +%s) + $(cat '{state}/later')))"),
            );
            program(&bin.join("sleep"), "exec /bin/sleep 0.02");
            for name in ["awk", "grep", "stat"] {
                symlink(Path::new("/usr/bin").join(name), bin.join(name)).unwrap();
            }
            symlink("/bin/rm", bin.join("rm")).unwrap();
            symlink("/bin/cat", bin.join("cat")).unwrap();
            program(
                &dir.path().join("dialog"),
                &format!(
                    "echo \"$3\" | /usr/bin/sed \"s|^PATH=|PATH='{}':|\" | /bin/sh",
                    bin.display()
                ),
            );
            let root = Self {
                service: service(dir.path()),
                dir,
            };
            root.set("disabled", "0");
            root.set("later", "0");
            root.set(
                "lid",
                "\"AppleClamshellCausesSleep\" = Yes\n\"AppleClamshellState\" = No",
            );
            root
        }
        fn set(&self, name: &str, text: &str) {
            // A stand-in may read the file at any moment.
            let file = self.dir.path().join("next");
            fs::write(&file, text).unwrap();
            fs::rename(file, self.dir.path().join(name)).unwrap();
        }
        fn get(&self, name: &str) -> String {
            fs::read_to_string(self.dir.path().join(name)).unwrap_or_default()
        }
        /// What launchd does, as this user.
        fn start(&self) -> Process {
            let [(program, _), _] = self.service.files();
            std::process::Command::new(program)
                .arg(&self.service.lease)
                .env("PATH", self.dir.path().join("bin"))
                .spawn()
                .unwrap()
        }
        async fn until(&self, name: &str, text: &str) {
            let wait = async {
                while self.get(name).trim() != text {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            };
            let seen = timeout(Duration::from_secs(15), wait).await;
            assert!(seen.is_ok(), "{name}: {:?}, not {text:?}", self.get(name));
        }
    }

    fn signal(process: &mut Process, signal: i32) {
        // SAFETY: the process is a child of this test that nobody has reaped.
        unsafe { libc::kill(process.id() as i32, signal) };
        process.wait().unwrap();
    }

    #[tokio::test]
    async fn the_service_is_installed_whole_or_not_at_all() {
        for (name, dialog, expected) in [
            ("accepted", None, ""),
            (
                "cancelled",
                Some("echo '0:99: execution error: User canceled. (-128)' >&2; exit 1"),
                "The administrator password was not given.",
            ),
            (
                "managed",
                Some(
                    "echo '0:99: execution error: Not allowed by your organization. (1)' >&2; exit 1",
                ),
                "Not allowed by your organization. (1)",
            ),
        ] {
            let root = Root::new();
            if let Some(text) = dialog {
                program(&root.service.dialog, text);
            }
            let result = root.service.install().await;
            assert_eq!(root.service.installed(), result.is_ok(), "{name}");
            assert!(
                result.err().unwrap_or_default().ends_with(expected),
                "{name}"
            );
            if dialog.is_some() {
                continue;
            }
            let [(program, _), (plist, _)] = root.service.files();
            let mode = |path: &Path| fs::metadata(path).unwrap().permissions().mode() & 0o777;
            assert_eq!((mode(&program), mode(&plist)), (0o755, 0o644));
            assert!(
                root.get("launchd")
                    .ends_with(&format!("bootstrap system {}\n", plist.display()))
            );
            let read = std::process::Command::new("/usr/bin/plutil")
                .args(["-extract", "ProgramArguments", "json", "-o", "-"])
                .arg(&plist)
                .output()
                .unwrap();
            let args: Vec<PathBuf> = serde_json::from_slice(&read.stdout).unwrap();
            assert_eq!(args, [program.clone(), root.service.lease.clone()]);
            // An older version does not count, and a new installation replaces it.
            fs::write(&program, "old").unwrap();
            assert!(!root.service.installed());
            root.service.install().await.unwrap();
            assert!(root.service.installed());
        }
    }

    #[tokio::test]
    async fn sleep_is_off_only_while_the_lease_is_fresh() {
        let root = Root::new();
        root.service.install().await.unwrap();
        let now = SystemTime::now;
        let on = "-a disablesleep 1";
        let off = "-a disablesleep 0";
        // `pmset` logs a call after it has changed the setting, so only the log says that it is done.
        let mut calls = Vec::new();
        macro_rules! called {
            ($($call:expr),+) => {
                calls.extend([$($call),+]);
                root.until("calls", &calls.join("\n")).await;
            };
        }

        // A kill or a reboot left the setting on.
        root.set("disabled", "1");
        let mut service = root.start();
        called!(off);

        root.service.renew(now()).unwrap();
        called!(on);
        root.service.renew(SystemTime::UNIX_EPOCH).unwrap();
        called!(off);

        // A clock that went back must not keep a lease fresh for longer.
        root.service.renew(now()).unwrap();
        called!(on);
        root.set("later", "-100");
        called!(off);
        root.set("later", "0");

        // Under a closed lid the Mac has to go to sleep then, but not with another display.
        for (causes, slept) in [("No", false), ("Yes", true)] {
            root.service.renew(now()).unwrap();
            called!(on);
            root.set(
                "lid",
                &format!("\"AppleClamshellCausesSleep\" = {causes}\n\"AppleClamshellState\" = Yes"),
            );
            root.service.renew(SystemTime::UNIX_EPOCH).unwrap();
            if slept {
                called!(off, "sleepnow");
            } else {
                called!(off);
            }
        }

        // Shutdown, or turned off in System Settings.
        root.service.renew(now()).unwrap();
        called!(on);
        signal(&mut service, libc::SIGTERM);
        assert_eq!(root.get("disabled").trim(), "0");
        // The same while it turns sleep off.
        root.set("interrupt", "");
        root.start().wait().unwrap();
        assert_eq!(root.get("disabled").trim(), "0");
        fs::remove_file(root.dir.path().join("interrupt")).unwrap();

        // The option was turned off, or Heldout's folder is gone.
        let mut service = root.start();
        root.until("disabled", "1").await;
        fs::remove_file(&root.service.lease).unwrap();
        service.wait().unwrap();
        assert_eq!(root.get("disabled").trim(), "0");
        assert!(root.service.files().iter().all(|(path, _)| !path.exists()));
        assert!(
            root.get("launchd")
                .ends_with(&format!("bootout system/{LABEL}\n"))
        );
    }

    /// Runs only as the process that the test below kills.
    #[tokio::test]
    async fn a_daemon_that_works_until_it_is_killed() {
        let Some(dir) = env::var_os("TEST_HELDOUT_AWAKE") else {
            return;
        };
        let mut keeper = Keeper::new(service(Path::new(&dir)), |mode| holder(MAC, mode));
        loop {
            keeper.step(Mode::Closed, agents(1), async || ready()).await;
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    #[tokio::test]
    async fn a_killed_daemon_and_a_killed_service_leave_sleep_as_it_was() {
        let root = Root::new();
        root.service.install().await.unwrap();
        let test = "awake::tests::service::a_daemon_that_works_until_it_is_killed";
        let mut daemon = std::process::Command::new(env::current_exe().unwrap())
            .args(["--exact", test])
            .env("TEST_HELDOUT_AWAKE", root.dir.path())
            .stdout(Stdio::null())
            .spawn()
            .unwrap();
        let mut service = root.start();
        root.until("disabled", "1").await;
        signal(&mut service, libc::SIGKILL);
        signal(&mut daemon, libc::SIGKILL);
        assert_eq!(root.get("disabled").trim(), "1");
        // launchd starts the service again.
        let mut service = root.start();
        root.set("calls", "");
        root.set("later", "61");
        root.until("calls", "-a disablesleep 0").await;
        signal(&mut service, libc::SIGTERM);
    }
}
