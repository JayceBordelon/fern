//! Keeps the computer awake while agents work.
//!
//! An idle assertion needs no rights, and the system drops it with its process. It does not hold off
//! the sleep of a closed lid. On a Mac only `pmset disablesleep` does that. It needs root, and it stays
//! set after its caller dies and after a reboot. So a launchd service (`assets/awake.sh`) sets it only
//! while this daemon renews a file, and clears it when the renewals stop. launchd starts the service
//! again after a kill and at boot.
//!
//! Two smaller designs can leave a Mac that never sleeps. After a sudoers rule nobody clears the setting
//! of a killed daemon, and every agent could set it. The kernel's own lid flag (`kPMSetClamshellSleepState`)
//! needs no root, but it also outlives its caller, and macOS's powerd writes the same flag.
use crate::{daemon::Daemon, workspace};
use anyhow::{Context, Result};
use serde_json::{Value, json};
use std::{
    fs, io,
    path::PathBuf,
    process::Stdio,
    sync::{Arc, Mutex, atomic::Ordering::SeqCst},
    time::{Duration, SystemTime},
};
use tokio::{
    process::{Child, ChildStdin, Command},
    sync::{Notify, watch},
    task::JoinHandle,
    time::{Instant, interval, timeout},
};

const MAC: bool = cfg!(target_os = "macos");
const COMPUTER: &str = if MAC { "Mac" } else { "computer" };
const LABEL: &str = "app.heldout.awake";
const SERVICE: &str = include_str!("../assets/awake.sh");
const PROMPT: &str = "Heldout installs a small system service that keeps this Mac awake with the lid closed while agents work.";
const DIALOG: &str = "on run argv
do shell script (item 1 of argv) with prompt (item 2 of argv) with administrator privileges
end run";
/// A turn often follows another at once, so work counts as over at the second look without any.
const LOOK: Duration = Duration::from_secs(3);
/// A busy computer can take long to answer. The lease has to outlive it.
const READ: Duration = Duration::from_secs(20);
/// How long the service may take to act on a new lease.
const START: Duration = Duration::from_secs(20);
const LOW_BATTERY: u8 = 20;

/// The setting, and also what Heldout does at the moment.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord)]
enum Mode {
    Off,
    #[default]
    Open,
    Closed,
}

impl Mode {
    fn name(self) -> &'static str {
        match self {
            Mode::Off => "off",
            Mode::Open => "open",
            Mode::Closed => "closed",
        }
    }
    fn parse(name: &str) -> Option<Self> {
        [Mode::Off, Mode::Open, Mode::Closed]
            .into_iter()
            .find(|mode| mode.name() == name)
    }
    fn save(self) -> Result<()> {
        workspace::configure("awake", self.name().into())
    }
}

/// What the daemon runs right now. Agents and turns that wait for the user are not in it.
#[derive(Clone, Copy, Default, PartialEq)]
struct Work {
    lead: bool,
    agents: usize,
}

impl Work {
    fn of(app: &Daemon) -> Self {
        let session = &app.session;
        Self {
            lead: session.busy.load(SeqCst) && !session.asking.load(SeqCst),
            agents: app.workers.busy(None),
        }
    }
    fn text(self) -> String {
        let agents = match self.agents {
            1 => "1 agent".into(),
            n => format!("{n} agents"),
        };
        match self {
            Work { agents: 0, .. } => "Orchestrator working".into(),
            Work { lead: true, .. } => format!("Orchestrator and {agents} working"),
            _ => format!("{agents} working"),
        }
    }
}

#[derive(Debug, Default, PartialEq)]
struct Power {
    /// Whether the lid is closed and that would cause sleep. With another display it does not. None
    /// without a lid.
    closed: Option<bool>,
    /// The charge in percent.
    battery: Option<u8>,
    /// Whether the system says that a charger feeds it, however little that gives.
    charger: bool,
    hot: bool,
    /// The root service has turned sleep off.
    sleepless: bool,
}

impl Power {
    async fn read() -> Self {
        let script = if MAC {
            "/usr/sbin/ioreg -r -k AppleClamshellState -d 1
            /usr/bin/pmset -g batt
            /usr/bin/notifyutil -g com.apple.system.thermalpressurelevel"
        } else {
            "/bin/cat /proc/acpi/button/lid/*/state /sys/class/power_supply/BAT*/status \
            /sys/class/power_supply/BAT*/capacity"
        };
        let mut command = Command::new("/bin/sh");
        command.args(["-c", script]).stdin(Stdio::null());
        let output = timeout(READ, command.kill_on_drop(true).output()).await;
        let text = output.ok().and_then(Result::ok).map(|out| out.stdout);
        let text = String::from_utf8_lossy(&text.unwrap_or_default()).into_owned();
        if MAC {
            Self::mac(&text)
        } else {
            Self::linux(&text)
        }
    }
    fn mac(text: &str) -> Self {
        let has = |line: &str| text.contains(line);
        let lid = |state: &str| has(&format!("\"AppleClamshellState\" = {state}"));
        let level = text.split_once("thermalpressurelevel ");
        Self {
            closed: (lid("Yes") || lid("No"))
                .then(|| lid("Yes") && has("\"AppleClamshellCausesSleep\" = Yes")),
            battery: percent(text),
            charger: !has("'Battery Power'"),
            // Nominal, moderate, heavy, trapping, sleeping. Foundation calls heavy "serious".
            hot: level.is_some_and(|(_, level)| level.trim().parse().is_ok_and(|n: u8| n >= 2)),
            sleepless: has("\"SleepDisabled\" = Yes"),
        }
    }
    /// Linux has no common report of thermal pressure. Its drivers pass on what the battery says about
    /// itself, so "Charging" does not promise that the charge rises.
    fn linux(text: &str) -> Self {
        let mut lines = text.lines();
        Self {
            closed: lines
                .clone()
                .find_map(|line| Some(line.strip_prefix("state:")?.trim() == "closed")),
            battery: lines.find_map(|line| line.parse().ok()),
            charger: !text.contains("Discharging"),
            ..Self::default()
        }
    }
    /// Why the lid has to work as usual. While sleep is off, macOS itself does not sleep at an empty
    /// battery or in heat either.
    fn limit(&self, drains: bool) -> Option<String> {
        match self {
            Power { closed: None, .. } => Some("the state of the lid is unknown".into()),
            Power {
                battery: Some(n), ..
            } if drains && *n <= LOW_BATTERY => Some(format!("battery at {n} percent")),
            Power { hot: true, .. } => Some("the system reports serious thermal pressure".into()),
            _ => None,
        }
    }
}

/// The charge since the charger was connected.
#[derive(Default)]
struct Charge {
    last: Option<u8>,
    falling: bool,
}

impl Charge {
    /// Whether the battery drains. A weak charger gives less than a busy computer takes, and the system
    /// still reports "charging". Only another number changes the answer, so it holds between two looks.
    fn drains(&mut self, power: &Power) -> bool {
        if !power.charger {
            *self = Self::default();
            return true;
        }
        if let Some(now) = power.battery
            && let Some(last) = self.last.replace(now)
            && now != last
        {
            self.falling = now < last;
        }
        self.falling
    }
}

fn percent(text: &str) -> Option<u8> {
    let (before, _) = text.split_once('%')?;
    let start = before.trim_end_matches(|c: char| c.is_ascii_digit()).len();
    before[start..].parse().ok()
}

/// The Mac's side: where the root service is installed, who asks for the password, the lease it
/// follows, and what turns the display off. Tests replace all of it.
struct Service {
    root: PathBuf,
    dialog: PathBuf,
    pmset: PathBuf,
    lease: PathBuf,
}

impl Default for Service {
    fn default() -> Self {
        Self {
            root: "/".into(),
            dialog: "/usr/bin/osascript".into(),
            pmset: "/usr/bin/pmset".into(),
            lease: crate::state_dir().join("awake"),
        }
    }
}

impl Service {
    /// The path and the content of the program, then of its launchd job.
    fn files(&self) -> [(PathBuf, String); 2] {
        let library = self.root.join("Library");
        let program = library.join("PrivilegedHelperTools").join(LABEL);
        let text = |path: &PathBuf| {
            let text = path.to_string_lossy().replace('&', "&amp;");
            text.replace('<', "&lt;")
        };
        let job = format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>{LABEL}</string>
  <key>AssociatedBundleIdentifiers</key><string>app.heldout.desktop</string>
  <key>ProgramArguments</key><array><string>{}</string><string>{}</string></array>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>1</integer>
</dict>
</plist>
"#,
            text(&program),
            text(&self.lease)
        );
        let plist = library.join("LaunchDaemons").join(format!("{LABEL}.plist"));
        [(program, SERVICE.into()), (plist, job)]
    }

    /// Linux needs no service. An older one does not count, because its files differ.
    fn installed(&self) -> bool {
        let same =
            |(path, text): (PathBuf, String)| fs::read(path).is_ok_and(|b| b == text.as_bytes());
        !MAC || self.files().into_iter().all(same)
    }

    /// What root runs. It carries the files and names the system's folders itself, because another
    /// program could change what it only copies or finds.
    fn script(&self) -> String {
        let quote = |text: &str| format!("'{}'", text.replace('\'', r"'\''"));
        let [(program, code), (plist, job)] = self
            .files()
            .map(|(path, text)| (quote(&path.to_string_lossy()), quote(&text)));
        format!(
            "set -e
PATH=/usr/bin:/bin:/usr/sbin:/sbin
umask 022
launchctl bootout system/{LABEL} 2>/dev/null || :
while launchctl print system/{LABEL} >/dev/null 2>&1; do sleep 0.2; done
rm -f {program} {plist}
mkdir -p \"$(dirname {program})\"
printf %s {code} > {program}
printf %s {job} > {plist}
chmod 755 {program}
launchctl bootstrap system {plist} || {{ rm -f {program} {plist}; exit 1; }}"
        )
    }

    /// Asks for the password and starts the service. The error is for the user.
    async fn install(&self) -> Result<(), String> {
        let failed = |why: &str| format!("The service was not installed. {why}");
        // Without a lease the service would remove itself.
        self.renew(SystemTime::UNIX_EPOCH)
            .map_err(|e| failed(&e.to_string()))?;
        let mut command = Command::new(&self.dialog);
        command.args(["-e", DIALOG, &self.script(), PROMPT]);
        command.env_clear().stdin(Stdio::null()).kill_on_drop(true);
        let output = command.output().await;
        let output = output.map_err(|e| failed(&e.to_string()))?;
        if output.status.success() {
            return Ok(());
        }
        let text = String::from_utf8_lossy(&output.stderr);
        if text.contains("(-128)") {
            return Err(failed("The administrator password was not given."));
        }
        let reason = text.trim().rsplit("execution error: ").next();
        Err(failed(reason.unwrap_or_default()))
    }

    fn renew(&self, at: SystemTime) -> io::Result<()> {
        let mut options = fs::File::options();
        let file = options.write(true).create(true).truncate(false);
        file.open(&self.lease)?.set_modified(at)
    }
}

/// What Settings shows, besides the setting itself.
#[derive(Clone, Default)]
struct Shown {
    state: String,
    /// Why something is not as the user chose it.
    note: Option<String>,
}

#[derive(Default)]
pub(crate) struct Awake {
    changed: Notify,
    shown: watch::Sender<Shown>,
    /// The installation while the system asks for the password.
    asking: Mutex<Option<JoinHandle<()>>>,
}

/// Answers Settings, and takes a new choice.
pub(crate) async fn request(app: &Arc<Daemon>, body: Value) -> Result<Value> {
    let awake = &app.awake;
    if let Some(name) = body["mode"].as_str() {
        choose(
            app,
            Mode::parse(name).context("Choose off, open or closed.")?,
        )?;
        let mut shown = awake.shown.subscribe();
        let _ = timeout(Duration::from_secs(1), shown.changed()).await;
    }
    let (mode, missing) = setting(&Service::default());
    let shown = awake.shown.borrow().clone();
    let asking = awake.asking.lock().unwrap().is_some();
    let lid = Power::read().await.closed.is_some();
    Ok(json!({
        "mode":if asking { Mode::Closed } else { mode }.name(),
        "lid":lid,
        "state":if asking { "Waiting for the administrator password." } else { &shown.state },
        "note":shown.note.or(missing.filter(|_| !asking)),
    }))
}

fn choose(app: &Arc<Daemon>, mode: Mode) -> Result<()> {
    let service = Service::default();
    let mut asking = app.awake.asking.lock().unwrap();
    if let Some(earlier) = asking.take() {
        earlier.abort();
    }
    app.awake.shown.send_modify(|shown| shown.note = None);
    if mode == Mode::Closed && !service.installed() {
        // The lid works as usual until the service runs.
        Mode::Open.save()?;
        let app = app.clone();
        *asking = Some(tokio::spawn(async move {
            let installed = service.install().await;
            let saved = installed.and_then(|()| mode.save().map_err(|e| e.to_string()));
            let mut asking = app.awake.asking.lock().unwrap();
            app.awake
                .shown
                .send_modify(|shown| shown.note = saved.err());
            *asking = None;
            app.awake.changed.notify_one();
        }));
    } else {
        if mode == Mode::Closed && MAC {
            // An earlier choice may just have taken the lease away.
            service.renew(SystemTime::UNIX_EPOCH)?;
        }
        mode.save()?;
    }
    app.awake.changed.notify_one();
    Ok(())
}

/// The setting as far as this computer can follow it.
fn setting(service: &Service) -> (Mode, Option<String>) {
    let stored = workspace::config().unwrap_or_default();
    let mode = stored
        .get("awake")
        .and_then(|name| Mode::parse(name.as_str()?));
    match mode.unwrap_or_default() {
        Mode::Closed if !service.installed() => {
            let note = "The service for the closed lid is missing or outdated. Choose the option again to install it.";
            (Mode::Open, Some(note.into()))
        }
        mode => (mode, None),
    }
}

/// Runs until the daemon stops it, which lets the computer sleep again.
pub(crate) async fn run(app: Arc<Daemon>) {
    let mut keeper = Keeper::new(Service::default(), |mode| holder(MAC, mode));
    let mut looks = interval(LOOK);
    loop {
        tokio::select! {
            _ = looks.tick() => {}
            _ = app.awake.changed.notified() => {}
        }
        let mode = {
            let asking = app.awake.asking.lock().unwrap();
            let (mode, _) = setting(&keeper.service);
            if mode != Mode::Closed && asking.is_none() {
                // Without its lease the service removes itself.
                let _ = fs::remove_file(&keeper.service.lease);
            }
            mode
        };
        let (state, note) = keeper.step(mode, Work::of(&app), Power::read).await;
        app.awake.shown.send_modify(|shown| {
            shown.state = state;
            shown.note = note.or(shown.note.take());
        });
    }
}

/// The process that holds the assertion. On Linux it ends with its input.
struct Holder {
    mode: Mode,
    child: Child,
    _input: Option<ChildStdin>,
}

struct Keeper {
    service: Service,
    command: fn(Mode) -> Command,
    holder: Option<Holder>,
    /// Since when the lease is renewed.
    leased: Option<Instant>,
    /// The lid was closed at the last look.
    closed: bool,
    charge: Charge,
    /// The most the system lets Heldout do, and why. It is tried again with the next work.
    most: Mode,
    refused: Option<String>,
    work: Work,
}

impl Keeper {
    fn new(service: Service, command: fn(Mode) -> Command) -> Self {
        Self {
            service,
            command,
            holder: None,
            leased: None,
            closed: false,
            charge: Charge::default(),
            most: Mode::Closed,
            refused: None,
            work: Work::default(),
        }
    }

    /// Follows the setting and the work. Returns the state in plain words, and why the lid may put the
    /// computer to sleep if that is new.
    async fn step<F: Future<Output = Power>>(
        &mut self,
        mode: Mode,
        now: Work,
        power: impl FnOnce() -> F,
    ) -> (String, Option<String>) {
        let work = if now == Work::default() {
            self.work
        } else {
            now
        };
        self.work = now;
        if mode == Mode::Off || work == Work::default() {
            self.release();
            (self.most, self.refused) = (Mode::Closed, None);
            let state = match mode {
                Mode::Off => format!("Off. Agents pause while the {COMPUTER} sleeps."),
                _ => format!("Nothing is running. The {COMPUTER} can sleep."),
            };
            return (state, None);
        }
        let power = match mode {
            Mode::Closed => power().await,
            _ => Power::default(),
        };
        let closed = power.closed == Some(true);
        let drains = self.charge.drains(&power);
        let limit = power.limit(drains).filter(|_| mode == Mode::Closed);
        // An assertion would keep a computer awake that just lost its reason to stay so.
        let wanted = match limit {
            Some(_) if closed => Mode::Off,
            Some(_) => Mode::Open,
            None => mode,
        };
        let had = self.holder.as_ref().map(|h| h.mode);
        while let Err(why) = self.hold(wanted.min(self.most)).await {
            self.most = match wanted.min(self.most) {
                Mode::Closed => Mode::Open,
                _ => Mode::Off,
            };
            eprintln!("heldout: the computer may sleep while agents work: {why}");
            self.refused = Some(why);
        }
        let held = wanted.min(self.most);
        if held == Mode::Closed && closed && !self.closed && MAC {
            // Without this the built-in display stays on under the lid. A failure only costs power.
            let _ = Command::new(&self.service.pmset)
                .arg("displaysleepnow")
                .spawn();
        }
        self.closed = closed;
        let late = self.leased.is_some_and(|at| at.elapsed() > START) && !power.sleepless;
        let why = limit.clone().or(self.refused.clone()).or(late.then(|| {
            "Heldout's service does not run. Check System Settings > General > Login Items & Extensions".into()
        }));
        let work = work.text();
        let state = match (held, why) {
            (Mode::Off, why) => format!("Not kept awake: {}.", why.unwrap_or_default()),
            (_, Some(why)) => format!("Awake until the lid closes: {work}. Reason: {why}."),
            (Mode::Closed, None) if power.sleepless || !MAC => {
                format!("Awake, also with the lid closed: {work}.")
            }
            _ => format!("Awake: {work}."),
        };
        let note = limit.filter(|_| had == Some(Mode::Closed)).map(|why| {
            let time = chrono::Local::now().format("%H:%M");
            let note = format!("Lid sleep was allowed at {time}: {why}.");
            eprintln!("heldout: {note}");
            note
        });
        (state, note)
    }

    /// Holds exactly this. An error says why the system refused it.
    async fn hold(&mut self, mode: Mode) -> Result<(), String> {
        if mode == Mode::Off {
            self.release();
            return Ok(());
        }
        let held = self.holder.as_mut().is_some_and(|holder| {
            holder.mode == mode && holder.child.try_wait().is_ok_and(|end| end.is_none())
        });
        if !held {
            self.holder = Some(Holder::start(mode, (self.command)(mode)).await?);
        }
        if !MAC {
            return Ok(());
        }
        if mode == Mode::Closed {
            let renewed = self.service.renew(SystemTime::now());
            renewed.map_err(|e| format!("{}: {e}", self.service.lease.display()))?;
            self.leased.get_or_insert_with(Instant::now);
        } else {
            self.expire();
        }
        Ok(())
    }

    fn release(&mut self) {
        self.holder = None;
        self.expire();
    }

    /// Without this the lease would still count for a minute.
    fn expire(&mut self) {
        if self.leased.take().is_some()
            && self.service.lease.exists()
            && let Err(error) = self.service.renew(SystemTime::UNIX_EPOCH)
        {
            eprintln!("heldout: a closed lid allows sleep in a minute: {error}");
        }
    }
}

impl Drop for Keeper {
    fn drop(&mut self) {
        self.release();
    }
}

impl Holder {
    async fn start(mode: Mode, mut command: Command) -> Result<Self, String> {
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        let program = command
            .as_std()
            .get_program()
            .to_string_lossy()
            .into_owned();
        let failed = |why: &str| format!("{program}: {why}");
        let mut child = command.spawn().map_err(|e| failed(&e.to_string()))?;
        let input = child.stdin.take();
        // A refusal ends it at once.
        if timeout(Duration::from_millis(500), child.wait())
            .await
            .is_ok()
        {
            let output = child.wait_with_output().await;
            let text = output.map(|out| String::from_utf8_lossy(&out.stderr).trim().to_owned());
            return Err(failed(&text.unwrap_or_default()));
        }
        Ok(Self {
            mode,
            child,
            _input: input,
        })
    }
}

/// A process that holds the assertion and ends with this one, however this one ends.
fn holder(mac: bool, mode: Mode) -> Command {
    let mut command;
    if mac {
        command = Command::new("/usr/bin/caffeinate");
        command.args(["-i", "-w", &std::process::id().to_string()]);
    } else {
        let lid = if mode == Mode::Closed {
            ":handle-lid-switch"
        } else {
            ""
        };
        command = Command::new("systemd-inhibit");
        command.arg(format!("--what=idle:sleep{lid}")).args([
            "--who=Heldout",
            "--why=Agents are working",
            "--mode=block",
            "cat",
        ]);
    }
    command
}

#[cfg(test)]
mod tests;
