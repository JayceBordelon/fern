//! The garden viewer. The compact sidebar is the default and `--full` keeps the whole pane. Both follow the wire
//! through one board, independently of animation and terminal speed.
use anyhow::{Context, Result};
use crossterm::{
    event::{Event, EventStream, KeyCode, KeyModifiers},
    terminal,
};
use futures_util::{StreamExt, TryStreamExt};
use serde_json::Value;
use std::{
    collections::BTreeMap,
    io::{self, IsTerminal},
    sync::Arc,
    time::Duration,
};
use tokio::{
    signal::unix::{SignalKind, signal},
    sync::{mpsc, watch},
    time::Instant,
};
use unicode_width::{UnicodeWidthChar, UnicodeWidthStr};

mod crew;
mod full;
mod legend;

const DAY: i64 = 86_400_000;
const LINGER: i64 = 180_000;
/// The most friends one run keeps. Past it the oldest finished ones are dropped.
const MAX_CREW: usize = 512;
/// Wire text kept per field, which is more than any pane draws.
const MAX_TEXT: usize = 256;

// Slots in the palette that comes with the sprites: Fern's own tones first, then the eight crew colors, then
// every token in DESIGN.md order. The sprites and the tests below pin the order.
const FROND: usize = 0;
const SECONDARY: usize = 1;
const DIM: usize = 2;
const EMBER: usize = 3;
const SPROUT: usize = 4;
const CREW: usize = 5;
const MOSS: usize = 15;
const TEXT: usize = 21;
const LINE: usize = 24;
/// Use the largest artwork that fits. Compact panes reserve the remaining rows for workers.
fn scene_size(room: usize, height: usize) -> Option<usize> {
    scene::SIZES
        .iter()
        .enumerate()
        .filter(|(_, (w, h))| *w <= room && *h <= height)
        .max_by_key(|(_, (w, h))| w * h)
        .map(|(size, _)| size)
}

/// Wire text cut to a length a pane could draw.
fn short(text: &str) -> String {
    text.chars().take(MAX_TEXT).collect()
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum Family {
    Anthropic,
    OpenAi,
    #[default]
    Neutral,
}
impl Family {
    fn of(name: &str) -> Self {
        match name {
            "anthropic" => Self::Anthropic,
            "openai" => Self::OpenAi,
            _ => Self::Neutral,
        }
    }
}

#[derive(Default)]
struct Member {
    title: Option<String>,
    role: Option<String>,
    full: bool,
    started: Option<i64>,
    end: Option<i64>,
    failed: bool,
    progress: Option<(u64, u64)>,
    color: usize,
    family: Family,
    model: Option<String>,
    effort: Option<String>,
    /// The milestone it is on, and when it newly reached one.
    label: String,
    grew: Option<i64>,
}
impl Member {
    /// Takes in an agent record. What it names replaces what was known, and what it leaves out stays.
    fn describe(&mut self, item: &Value) {
        let text = |key: &str| item[key].as_str().map(short);
        if let Some(title) = text("title") {
            self.title = Some(title);
        }
        if let Some(role) = text("role") {
            self.role = Some(role);
        }
        if let Some(model) = text("model") {
            self.model = Some(model);
        }
        if let Some(effort) = text("effort") {
            self.effort = Some(effort);
        }
        if let Some(family) = item["family"].as_str() {
            self.family = Family::of(family);
        }
        // A rename or model update alone cannot revoke a worker's access.
        if let Some(access) = item.get("access") {
            self.full = access == "full";
        }
    }
}
#[derive(Default)]
struct Run {
    last: i64,
    fill: Option<u64>,
    prunes: u64,
    crew: BTreeMap<String, Member>,
    harness: String,
    /// The driver, whose context window the fern follows.
    main: Option<Member>,
}
impl Run {
    /// Drops the friends past the cap, finished ones first and the longest finished before the rest.
    fn shed(&mut self) {
        while self.crew.len() > MAX_CREW {
            let Some(gone) = self
                .crew
                .iter()
                .min_by_key(|(_, m)| (m.end.is_none(), m.end, m.started))
                .map(|(id, _)| id.clone())
            else {
                return;
            };
            self.crew.remove(&gone);
        }
    }
}
#[derive(Default)]
struct Board {
    runs: BTreeMap<String, Run>,
    current: String,
}
impl Board {
    fn apply(&mut self, msg: &Value) {
        self.apply_at(msg, crate::now_ms());
    }
    /// Takes in one record of the stream. `clock` is the time it arrived, which stamps a milestone just reached.
    fn apply_at(&mut self, msg: &Value, clock: i64) {
        let Some((kind, item)) = msg.as_object().and_then(|m| m.iter().next()) else {
            return;
        };
        let Some(id) = item["run_id"].as_str() else {
            return;
        };
        let prev = self.runs.get(&self.current).map(|r| r.last);
        let run = self.runs.entry(id.to_owned()).or_default();
        if run.last == 0 {
            run.last = ["started_ms", "first_ms", "ts_ms"]
                .iter()
                .find_map(|k| item[*k].as_i64())
                .unwrap_or_default();
        }
        if kind == "event" {
            run.last = run.last.max(item["recv_ms"].as_i64().unwrap_or_default());
        }
        if prev.is_none_or(|last| run.last > last) {
            self.current = id.to_owned();
        }
        if let Some(harness) = item["harness"].as_str().filter(|_| kind == "run") {
            run.harness = short(harness);
        }
        let Some(agent) = item["agent_id"].as_str() else {
            return;
        };
        if agent == "main" {
            if kind == "agent" {
                run.main.get_or_insert_with(Member::default).describe(item);
            }
            if kind != "event" {
                return;
            }
            let fill = item["fill_pm"].as_u64().map(|p| p.min(1000));
            match item["kind"].as_str() {
                Some("clear") => {
                    run.prunes += 1;
                    run.fill = Some(0);
                }
                Some(k @ ("usage" | "compaction")) if fill.is_some() => {
                    if k == "compaction"
                        || (item["harness"] == "codex"
                            && run
                                .fill
                                .zip(fill)
                                .is_some_and(|(old, next)| next * 5 < old * 3))
                    {
                        run.prunes += 1;
                    }
                    run.fill = fill;
                }
                _ => (),
            }
            return;
        }
        let agent = short(agent);
        if kind == "agent" {
            let next = run.crew.len() % 8;
            run.crew
                .entry(agent)
                .or_insert_with(|| Member {
                    color: next,
                    ..Member::default()
                })
                .describe(item);
            run.shed();
            return;
        }
        let Some(m) = run.crew.get_mut(&agent) else {
            return;
        };
        match kind.as_str() {
            "milestone" => {
                let next = item["done"]
                    .as_u64()
                    .zip(item["total"].as_u64())
                    .filter(|(n, t)| *t > 0 && n <= t);
                if let (Some((was, _)), Some((now, _))) = (m.progress, next)
                    && now > was
                {
                    m.grew = Some(clock);
                }
                m.progress = next;
                m.label = item["label"].as_str().map(short).unwrap_or_default();
            }
            "event" if item["kind"] == "agent_start" => {
                m.started = item["ts_ms"].as_i64();
                m.end = None;
                m.failed = false;
            }
            "event" if item["kind"] == "agent_end" => {
                m.end = item["ts_ms"].as_i64();
                m.failed = item["ok"] == 0;
            }
            _ => (),
        }
    }
}

#[cfg(feature = "art")]
pub mod demo;
mod scene;
use scene::Scene;

fn fit(s: &str, width: usize) -> String {
    let clean: String = s.chars().filter(|c| !c.is_control()).collect();
    if clean.width() <= width {
        return clean;
    }
    let mut left = width.saturating_sub(1);
    let mut t = String::new();
    for c in clean.chars() {
        let Some(rest) = left.checked_sub(c.width().unwrap_or(0)) else {
            break;
        };
        t.push(c);
        left = rest;
    }
    // Marks that join the cell before them can leave the cut text wider than its parts.
    while t.width() > width.saturating_sub(1) && t.pop().is_some() {}
    t.truncate(t.trim_end().len());
    if width > 0 {
        t.push('…')
    }
    t
}

/// The palette that comes with the sprites, as the escape sequences for true color or for the 256 colors.
fn palette(rgb: bool) -> Vec<String> {
    let colors: Vec<[String; 2]> =
        serde_json::from_str(include_str!(concat!(env!("OUT_DIR"), "/colors.json")))
            .expect("invalid built-in palette");
    colors
        .into_iter()
        .map(|pair| pair[usize::from(rgb)].clone())
        .collect()
}

/// What a viewer draws: the rows for a screen from the board, and when it next has something due.
trait Surface {
    fn render(
        &mut self,
        board: &Board,
        attach: Option<&str>,
        cols: usize,
        rows: usize,
        note: &str,
        ms: i64,
    ) -> (Vec<String>, Option<Instant>);
    /// Whether the stream should carry plan usage too.
    fn plans(&self) -> bool {
        false
    }
    /// Takes in a record of the stream that is not the board's.
    fn learn(&mut self, _msg: &Value) {}
    /// What the bottom line says while a replay plays, and once it has played through.
    fn replaying(&self, _file: &str) -> String {
        String::new()
    }
    fn replayed(&self, _file: &str) -> String {
        "replayed · q to quit".into()
    }
}

struct View {
    palette: Vec<String>,
    scene: Scene,
    still: bool,
}
impl View {
    fn new(still: bool, rgb: bool) -> Self {
        Self {
            palette: palette(rgb),
            scene: Scene::default(),
            still,
        }
    }
}
impl Surface for View {
    fn render(
        &mut self,
        board: &Board,
        attach: Option<&str>,
        cols: usize,
        rows: usize,
        note: &str,
        ms: i64,
    ) -> (Vec<String>, Option<Instant>) {
        let mut out = Vec::new();
        if cols == 0 || rows == 0 {
            return (out, None);
        }
        let now = Instant::now();
        let id = attach.unwrap_or(&board.current);
        let empty = Run::default();
        let run = board.runs.get(id).unwrap_or(&empty);
        let mut crew: Vec<_> = run
            .crew
            .iter()
            .filter(|(_, m)| {
                m.started.is_some() && m.end.is_none_or(|end| ms < end.saturating_add(LINGER))
            })
            .collect();
        crew.sort_by_key(|(_, m)| m.started);
        let mut wake = crew.iter().filter_map(|(_, m)| m.end).min().map(|end| {
            now + Duration::from_millis(
                end.saturating_add(LINGER).saturating_sub(ms).clamp(0, DAY) as u64
            )
        });
        let gutter = usize::from(cols >= 10);
        let room = cols - 2 * gutter;
        let indent = " ".repeat(gutter);
        let ink = &self.palette;
        let fill = run
            .fill
            .map(|x| format!("{}%", (x + 5) / 10))
            .unwrap_or("--".into());
        let context = if room >= 17 {
            format!("{fill} context")
        } else {
            fill
        };
        let label = if room >= context.len() + 5 {
            "fern"
        } else {
            ""
        };
        let remaining = room.saturating_sub(label.len());
        if rows > 1 || crew.is_empty() {
            out.push(format!(
                "{indent}{}{label}{}{:>remaining$}",
                ink[0],
                ink[1],
                fit(&context, remaining)
            ));
        }
        let footer =
            usize::from(!note.is_empty() && rows > out.len() + usize::from(!crew.is_empty()));
        let available = rows - out.len() - footer;
        let height = available.saturating_sub(crew.len().min(4));
        let size = scene_size(room.min(26), height.min(8));
        if let Some(size) = size {
            let width = scene::SIZES[size].0;
            let art = self.scene.show(id, run, size, self.still, now);
            for row in art {
                let mut line = " ".repeat((cols - width) / 2);
                for (color, text) in row {
                    line += &ink[*color];
                    line += text
                }
                out.push(line);
            }
            if let Some(due) = self.scene.due {
                wake = Some(wake.map_or(due, |w| w.min(due)))
            }
        } else if height > 0 && room >= 2 {
            out.push(format!("{indent}{}⢞⡳", ink[0]));
        }
        if rows - out.len() - footer > crew.len() && !crew.is_empty() && size.is_some() {
            out.push(String::new())
        }
        let slots = rows - out.len() - footer;
        // Keep warnings on screen first. Preserve start order among the
        // workers that make the cut, so names don't jump as statuses change.
        let count = if slots < crew.len() && slots > 0 {
            crew.sort_by_key(|(_, m)| match (m.full, m.failed, m.end) {
                (true, _, _) => 0,
                (_, true, _) => 1,
                (_, _, None) => 2,
                _ => 3,
            });
            let kept = slots.saturating_sub(1).max(1);
            crew[..kept].sort_by_key(|(_, m)| m.started);
            kept
        } else {
            slots.min(crew.len())
        };
        for (key, m) in &crew[..count] {
            let mark = if m.failed {
                "✗"
            } else if m.end.is_some() {
                "✓"
            } else {
                "•"
            };
            let color = if m.failed { 3 } else { 5 + m.color };
            let name = m
                .title
                .as_deref()
                .filter(|s| !s.is_empty())
                .or(m.role.as_deref())
                .unwrap_or(key);
            let name = legend::clean(name);
            let mut suffix = if m.full {
                "! full".to_string()
            } else {
                String::new()
            };
            if m.end.is_none()
                && let Some((n, t)) = m.progress
            {
                let ratio = format!("{n}/{t}");
                let reserved = suffix.len() + usize::from(!suffix.is_empty());
                if name.width() + ratio.len() + reserved + 3 <= room {
                    suffix = if m.full {
                        format!("{ratio} {suffix}")
                    } else {
                        ratio
                    };
                }
            }
            if room < 3 + suffix.len() {
                out.push(format!(
                    "{indent}{}{}",
                    ink[3],
                    fit(if m.full { "! full" } else { mark }, room)
                ));
                continue;
            }
            let name = fit(
                &name,
                room - 2 - suffix.len() - usize::from(!suffix.is_empty()),
            );
            let pad = if suffix.is_empty() {
                0
            } else {
                room - name.width() - 2 - suffix.len()
            };
            out.push(format!(
                "{indent}{}{mark} {name}{}{}{suffix}",
                ink[color],
                " ".repeat(pad),
                ink[if m.full { 3 } else { 1 }]
            ));
        }
        if count < crew.len() && count < slots {
            let hidden = &crew[count..];
            let failed = hidden.iter().any(|(_, m)| m.failed);
            let full = hidden.iter().any(|(_, m)| m.full);
            let extra = format!(
                "{}{}+{} more",
                if failed { "✗ " } else { "" },
                if full { "! full " } else { "" },
                hidden.len()
            );
            out.push(format!(
                "{indent}{}{}",
                ink[if failed || full { 3 } else { 1 }],
                fit(&extra, room)
            ));
        }
        if footer != 0 {
            out.push(format!("{indent}{}{}", ink[1], fit(note, room)))
        }
        (out, wake)
    }
}

mod output;

#[cfg(test)]
fn patch(old: &[String], next: &[String], clear: bool) -> String {
    let mut bytes = String::new();
    patch_into(&mut bytes, old, next, clear);
    bytes
}

fn patch_into(bytes: &mut String, old: &[String], next: &[String], clear: bool) {
    use std::fmt::Write;
    bytes.clear();
    if clear {
        bytes.push_str("\x1b[2J")
    }
    for i in 0..if clear {
        next.len()
    } else {
        next.len().max(old.len())
    } {
        if !clear && old.get(i) == next.get(i) {
            continue;
        }
        let _ = write!(
            bytes,
            "\x1b[{};1H\x1b[2K{}\x1b[0m",
            i + 1,
            next.get(i).map(String::as_str).unwrap_or("")
        );
    }
}
enum Update {
    Msg(Value),
    Done(Result<()>),
}
/// The daemon's stream from the start of its log. `usage=1` adds the plan usage a viewer draws, and `run` follows
/// just one run.
fn stream_url(attach: Option<&str>, plans: bool) -> Result<url::Url> {
    let mut url = url::Url::parse(&format!("{}/stream?after=0", crate::GARDEN_URL))?;
    if plans {
        url.query_pairs_mut().append_pair("usage", "1");
    }
    if let Some(run) = attach {
        url.query_pairs_mut().append_pair("run", run);
    }
    Ok(url)
}
async fn read_stream(
    attach: Option<String>,
    file: Option<String>,
    plans: bool,
    tx: &mpsc::Sender<Update>,
) -> Result<()> {
    let replay = file.is_some();
    let source: Box<dyn tokio::io::AsyncRead + Unpin + Send> = if let Some(path) = file {
        Box::new(
            tokio::fs::File::open(&path)
                .await
                .with_context(|| format!("cannot open replay {path}"))?,
        )
    } else {
        let body = crate::client()
            .get(stream_url(attach.as_deref(), plans)?)
            .send()
            .await?
            .error_for_status()?
            .bytes_stream()
            .map_err(io::Error::other);
        Box::new(tokio_util::io::StreamReader::new(body))
    };
    let mut lines = crate::wire::lines(source);
    let mut last = None;
    while let Some(line) = lines.try_next().await? {
        if line.trim().is_empty() {
            continue;
        }
        let msg: Value = serde_json::from_str(&line).context("invalid garden record")?;
        if replay
            && let Some(t) = msg["event"]["recv_ms"].as_i64()
            && let Some(prev) = last.replace(t)
        {
            tokio::time::sleep(Duration::from_millis(
                t.saturating_sub(prev).clamp(0, 1000) as u64
            ))
            .await;
        }
        if tx.send(Update::Msg(msg)).await.is_err() {
            break;
        }
    }
    Ok(())
}
/// Whether the terminal draws exact colors: as `FERN_TRUECOLOR` says, else as the terminal says it does.
fn truecolor() -> bool {
    use std::env::var;
    match var("FERN_TRUECOLOR").as_deref() {
        Ok("0") => false,
        Ok("1") => true,
        _ => {
            let names = ["COLORTERM", "TERM", "TERM_PROGRAM"]
                .map(|k| var(k).unwrap_or_default().to_lowercase())
                .join(" ");
            [
                "truecolor",
                "24bit",
                "direct",
                "ghostty",
                "iterm.app",
                "wezterm",
                "vscode",
                "kitty",
                "alacritty",
                "warpterminal",
            ]
            .iter()
            .any(|s| names.contains(s))
        }
    }
}
/// Whether the person asked for less motion.
fn reduced_motion() -> bool {
    std::env::var("FERN_REDUCED_MOTION").as_deref() == Ok("1")
}
/// The compact sidebar: the context fill, the gardener's scene and a line for each agent.
pub async fn garden(attach: Option<String>, file: Option<String>, note: String) -> Result<()> {
    drive(View::new(reduced_motion(), truecolor()), attach, file, note).await
}
/// The whole pane: the driver's badge and the life of every agent in the header, a friend for each agent in the
/// garden with its badge and milestones over it, the plan usage table and a footer.
pub async fn full_garden(
    attach: Option<String>,
    file: Option<String>,
    mut note: String,
) -> Result<()> {
    let full = full::Full::new(reduced_motion(), truecolor());
    if note.is_empty()
        && let Some(path) = &file
    {
        note = full.replaying(path);
    }
    drive(full, attach, file, note).await
}
async fn drive<S: Surface>(
    mut view: S,
    attach: Option<String>,
    file: Option<String>,
    mut note: String,
) -> Result<()> {
    let replay = file.is_some();
    let path = file.clone().unwrap_or_default();
    const BATCH_SIZE: usize = 256;
    let (tx, mut rx) = mpsc::channel(BATCH_SIZE);
    let filter = attach.clone();
    let plans = view.plans();
    let source = tokio::spawn(async move {
        let result = read_stream(filter, file, plans, &tx).await;
        let _ = tx.send(Update::Done(result)).await;
    });
    let tty = io::stdin().is_terminal();
    let mut interrupt = signal(SignalKind::interrupt())?;
    let mut term = signal(SignalKind::terminate())?;
    let mut hup = signal(SignalKind::hangup())?;
    let screen = Arc::new(output::Screen::open(tty)?);
    let out = screen.clone();
    let mut keys = tty.then(EventStream::new);
    let mut dimensions = terminal::size().unwrap_or((80, 24));
    let mut board = Board::default();
    // The writer holds one previous frame and receives only the latest screen.
    // Clone the reference, then drop the watch borrow before blocking on output.
    let (frames, mut writer) = watch::channel((0u64, Arc::new(Vec::<String>::new())));
    let mut output = tokio::spawn(async move {
        out.write(b"\x1b[?1049h\x1b[?25l").await?;
        let mut last = (0, Arc::new(Vec::new()));
        let mut bytes = String::new();
        while writer.changed().await.is_ok() {
            let next = writer.borrow_and_update().clone();
            patch_into(&mut bytes, &last.1, &next.1, last.0 != next.0);
            if !bytes.is_empty() {
                out.write(bytes.as_bytes()).await?;
            }
            last = next;
        }
        Ok::<_, io::Error>(())
    });
    let result = async {
        let mut generation = 1;
        let mut ended = false;
        let mut prune = Instant::now() + Duration::from_secs(60);
        let mut batch = Vec::with_capacity(BATCH_SIZE);
        loop {
            let ms = crate::now_ms();
            if !replay && Instant::now() >= prune {
                board.runs.retain(|id, r| Some(id) == attach.as_ref() || r.last > ms - DAY);
                prune = Instant::now() + Duration::from_secs(60);
            }
            let (cols, rows) = dimensions;
            let (screen, wake) = view.render(&board, attach.as_deref(), cols.into(), rows.into(), &note, ms);
            frames.send_replace((generation, Arc::new(screen)));
            let deadline = if replay { wake } else { Some(wake.unwrap_or(prune).min(prune)) };
            tokio::select! {
                _ = interrupt.recv() => break,
                _ = term.recv() => break,
                _ = hup.recv() => break,
                _ = frames.closed() => break,
                _ = async { tokio::time::sleep_until(deadline.unwrap()).await }, if deadline.is_some() => {},
                event = async { keys.as_mut().unwrap().next().await }, if keys.is_some() => match event {
                    Some(Ok(Event::Resize(c,r))) => {
                        dimensions = (c,r);
                        generation += 1;
                    }
                    Some(Ok(Event::Key(k))) if k.code == KeyCode::Char('q')
                        || (k.code == KeyCode::Char('c') && k.modifiers.contains(KeyModifiers::CONTROL)) => break,
                    Some(Err(e)) => return Err(e.into()),
                    None => break,
                    _ => {}
                },
                n = rx.recv_many(&mut batch, BATCH_SIZE), if !ended => {
                    if n == 0 {break;}
                    for update in batch.drain(..) {
                        match update {
                            Update::Msg(row) => {
                                board.apply(&row);
                                view.learn(&row);
                            }
                            Update::Done(r) => {
                                r?;
                                if !replay {return Ok(());}
                                note = view.replayed(&path);
                                ended = true;
                            }
                        }
                    }
                }
            }
        }
        Ok::<_, anyhow::Error>(())
    }.await;
    source.abort();
    drop(frames);
    if let Ok(done) = tokio::time::timeout(Duration::from_secs(1), &mut output).await {
        done??
    } else {
        output.abort();
        let _ = output.await;
    }
    result
}

#[cfg(test)]
mod testing {
    //! Boards for the tests of the viewers: a driver and agents that started a second apart.
    use super::*;
    use serde_json::json;

    pub(super) const T0: i64 = 1_800_000_000_000;
    pub(super) const TASKS: [&str; 12] = [
        "Restyle the countdown",
        "Review the diff",
        "Find the timer API",
        "Cover the tick",
        "Update the README",
        "Check contrast",
        "Trim the bundle",
        "Profile the tick",
        "Write the changelog",
        "Add a pause button",
        "Find dead styles",
        "Pick the digits font",
    ];

    /// Run `r` of Claude Code, its driver, and `n` agents `a0` and on, started a second apart from `T0`.
    pub(super) fn board(n: usize) -> Board {
        let mut b = Board::default();
        let at = T0;
        b.apply_at(
            &json!({"run":{"run_id":"r","harness":"claude-code","started_ms":at}}),
            at,
        );
        b.apply_at(
            &json!({"agent":{"run_id":"r","agent_id":"main","family":"anthropic","model":"claude-opus-5-5","effort":"high","first_ms":at}}),
            at,
        );
        for i in 0..n {
            let id = format!("a{i}");
            b.apply_at(
                &json!({"agent":{"run_id":"r","agent_id":id,"role":"implementer","title":TASKS[i % TASKS.len()],"family":"anthropic","model":"claude-sonnet-5-5","effort":"medium","first_ms":at}}),
                at,
            );
            start(&mut b, &id, T0 + i as i64 * 1000);
        }
        b
    }
    pub(super) fn start(b: &mut Board, agent: &str, at: i64) {
        b.apply_at(
            &json!({"event":{"run_id":"r","agent_id":agent,"kind":"agent_start","ts_ms":at,"recv_ms":at}}),
            at,
        );
    }
    pub(super) fn finish(b: &mut Board, agent: &str, ok: bool, at: i64) {
        b.apply_at(
            &json!({"event":{"run_id":"r","agent_id":agent,"kind":"agent_end","ts_ms":at,"recv_ms":at,"ok":i32::from(ok)}}),
            at,
        );
    }
    /// The driver's context window `fill_pm` full.
    pub(super) fn fill(b: &mut Board, fill_pm: u64, at: i64) {
        b.apply_at(
            &json!({"event":{"run_id":"r","agent_id":"main","kind":"usage","harness":"claude-code","ts_ms":at,"recv_ms":at,"fill_pm":fill_pm}}),
            at,
        );
    }
    pub(super) fn milestone(
        b: &mut Board,
        agent: &str,
        done: u64,
        total: u64,
        label: &str,
        at: i64,
    ) {
        b.apply_at(
            &json!({"milestone":{"run_id":"r","agent_id":agent,"done":done,"total":total,"label":label}}),
            at,
        );
    }
}

#[cfg(test)]
mod tests {
    use super::testing::*;
    use super::*;
    use serde_json::json;

    /// The run the compact viewer has always been checked against: a driver, two agents, a compaction.
    fn rfixture() -> Vec<Value> {
        let ev = |agent: &str, kind: &str, ts: i64, harness: &str| json!({"event":{"run_id":"rfixture","agent_id":agent,"kind":kind,"harness":harness,"ts_ms":ts,"recv_ms":ts}});
        let with = |mut event: Value, key: &str, value: Value| {
            event["event"][key] = value;
            event
        };
        let g = 1_800_000_000_000i64;
        vec![
            json!({"run":{"run_id":"rfixture","harness":"claude-code","started_ms":g + 1500}}),
            json!({"agent":{"run_id":"rfixture","agent_id":"main","family":"anthropic","model":"claude-opus-5-5","effort":"high","access":null,"first_ms":g + 1500}}),
            json!({"agent":{"run_id":"rfixture","agent_id":"a1","role":"Explore","family":"anthropic","model":"claude-sonnet-5-5","effort":"medium","access":null,"first_ms":g + 7000}}),
            json!({"agent":{"run_id":"rfixture","agent_id":"w1","role":"reviewer","family":"openai","model":"gpt-6.3-astra","effort":"xhigh","access":null,"first_ms":g + 9000}}),
            with(
                ev("main", "usage", g + 1500, "claude-code"),
                "fill_pm",
                json!(100),
            ),
            with(
                ev("main", "usage", g + 3000, "claude-code"),
                "fill_pm",
                json!(300),
            ),
            with(
                ev("main", "usage", g + 4500, "claude-code"),
                "fill_pm",
                json!(600),
            ),
            with(
                ev("main", "usage", g + 6000, "claude-code"),
                "fill_pm",
                json!(800),
            ),
            ev("a1", "agent_start", g + 7000, "claude-code"),
            with(
                ev("a1", "usage", g + 8000, "claude-code"),
                "fill_pm",
                json!(150),
            ),
            ev("w1", "agent_start", g + 9000, "codex"),
            with(ev("w1", "usage", g + 10500, "codex"), "fill_pm", json!(90)),
            with(
                ev("a1", "agent_end", g + 12000, "claude-code"),
                "ok",
                json!(1),
            ),
            with(
                ev("main", "compaction", g + 13000, "claude-code"),
                "fill_pm",
                json!(120),
            ),
            with(ev("w1", "agent_end", g + 14500, "codex"), "ok", json!(1)),
        ]
    }

    #[test]
    fn fixture() {
        let mut b = Board::default();
        for line in rfixture() {
            b.apply(&line)
        }
        let r = &b.runs["rfixture"];
        assert_eq!(r.prunes, 1);
        assert_eq!(r.fill, Some(120));
        assert_eq!(r.crew.len(), 2);
        assert!(r.crew.values().all(|m| m.end.is_some() && !m.failed));
        for w in [16, 20, 24, 28, 120] {
            let mut v = View::new(true, true);
            let (s, _) = v.render(&b, None, w, 24, "", 1800000015000);
            assert!(s.iter().any(|r| r.contains("reviewer")));
            assert!(patch(&s, &s, false).is_empty());
            assert!(patch(&s, &s[..1], false).contains("\x1b[2K"));
        }
    }
    #[test]
    fn no_escape_in_titles_or_lost_privilege_warning() {
        let mut b = Board::default();
        for i in 0..8 {
            b.apply(&json!({"agent":{"run_id":"a","agent_id":i.to_string(),"title":"a\u{1b}[0ma long worker","access":"full"}}));
            b.apply(&json!({"event":{"run_id":"a","agent_id":i.to_string(),"ts_ms":10,"kind":"agent_start"}}))
        }
        let (s, _) = View::new(true, false).render(&b, None, 20, 3, "", 10);
        assert!(s.iter().any(|r| r.contains("! full")));
        assert!(s.iter().all(|r| !r.contains("a\x1b")));
        assert!(s.last().unwrap().contains("more"))
    }

    #[test]
    fn a_short_sidebar_keeps_the_full_access_name_and_warning() {
        let mut b = board(6);
        b.apply(&json!({"agent":{"run_id":"r","agent_id":"a5","access":"full"}}));
        b.apply(&json!({"agent":{"run_id":"r","agent_id":"a5","title":"Au\u{202e}dit"}}));
        milestone(&mut b, "a5", 2, 3, "Check", T0 + 10_000);
        let mut view = View::new(true, true);
        for rows in 1..=4 {
            let (screen, _) = view.render(&b, None, 24, rows, "", T0 + 10_000);
            assert_eq!(screen.len(), rows);
            assert!(
                screen
                    .iter()
                    .any(|line| line.contains("Audit") && line.contains("2/3 ! full"))
            );
            if rows > 2 {
                assert!(screen.last().unwrap().contains("more"));
            }
        }
    }

    #[test]
    fn palette_slots_follow_the_design_tokens() {
        // DESIGN.md: each token's exact color, and the 256 color a terminal without true color draws instead.
        let tokens = [
            (FROND, "7bd88f", 114),
            (SECONDARY, "a4a7a4", 248),
            (DIM, "6f7472", 243),
            (EMBER, "e06c75", 167),
            (SPROUT, "b8f2c2", 157),
            (MOSS, "2f6b3f", 65),
            (TEXT, "c5c9c7", 251),
            (LINE, "1f262d", 235),
        ];
        let crew = [
            ("56bff5", 74),
            ("f59ad0", 218),
            ("e8d45a", 185),
            ("a582f5", 141),
            ("3fd6c0", 80),
            ("ea5fd2", 170),
            ("ece6d6", 254),
            ("6f9cf7", 69),
        ];
        let rgb = |hex: &str| {
            let n = |i: usize| u8::from_str_radix(&hex[i..i + 2], 16).unwrap();
            format!("\x1b[38;2;{};{};{}m", n(0), n(2), n(4))
        };
        let (exact, fallback) = (palette(true), palette(false));
        let named = tokens.into_iter().chain(
            crew.iter()
                .enumerate()
                .map(|(i, (h, a))| (CREW + i, *h, *a)),
        );
        for (slot, hex, ansi) in named {
            assert_eq!(exact[slot], rgb(hex), "slot {slot}");
            assert_eq!(fallback[slot], format!("\x1b[38;5;{ansi}m"), "slot {slot}");
        }
    }

    #[test]
    fn the_scene_keeps_the_compact_breakpoints() {
        for (room, height, size) in [
            (15, 30, None),
            (40, 6, None),
            (16, 7, Some(0)),
            (17, 30, Some(0)),
            (18, 7, Some(0)),
            (18, 8, Some(1)),
            (21, 12, Some(1)),
            (22, 8, Some(2)),
            (25, 8, Some(2)),
            (26, 8, Some(3)),
            (200, 7, Some(0)),
            (200, 50, Some(3)),
        ] {
            assert_eq!(
                scene_size(room.min(26), height.min(8)),
                size,
                "{room}x{height}"
            );
            if let Some(size) = size {
                assert!(scene::SIZES[size].0 <= room);
            }
        }
    }

    #[test]
    fn text_is_cut_to_its_width_with_an_ellipsis_and_no_dangling_space() {
        assert_eq!(fit("Write it up", 11), "Write it up");
        assert_eq!(fit("Write it up", 9), "Write it…");
        assert_eq!(fit("Write it up", 7), "Write…");
        assert_eq!(fit("Write it up", 1), "…");
        assert_eq!(fit("Write it up", 0), "");
        // A wide letter never straddles the cut, and a control never reaches the screen.
        for width in 1..14 {
            let cut = fit("日本語のタスク\u{1b}[31m\u{7}", width);
            assert!(cut.width() <= width, "{width}: {cut}");
            assert!(!cut.chars().any(char::is_control));
        }
        assert_eq!(fit("日本語", 5), "日本…");
        // Marks that join the letter before them are counted with it.
        let flag = fit("❤\u{fe0f}❤\u{fe0f}❤\u{fe0f}❤\u{fe0f}", 5);
        assert!(flag.width() <= 5, "{flag}");
    }

    #[test]
    fn agent_records_merge_and_keep_what_they_leave_out() {
        let mut b = board(1);
        b.apply(&json!({"agent":{"run_id":"r","agent_id":"a0","model":"gpt-6.3-astra","family":"openai","access":"full"}}));
        let m = &b.runs["r"].crew["a0"];
        assert_eq!(m.title.as_deref(), Some(TASKS[0]));
        assert_eq!(m.role.as_deref(), Some("implementer"));
        assert_eq!(m.model.as_deref(), Some("gpt-6.3-astra"));
        assert_eq!(m.effort.as_deref(), Some("medium"));
        assert_eq!(m.family, Family::OpenAi);
        assert!(m.full);
        // Title-only updates keep the warning. An explicit access change can remove it.
        b.apply(&json!({"agent":{"run_id":"r","agent_id":"a0","title":"Renamed"}}));
        let m = &b.runs["r"].crew["a0"];
        assert_eq!(m.title.as_deref(), Some("Renamed"));
        assert_eq!(m.family, Family::OpenAi);
        assert!(m.full);
        b.apply(&json!({"agent":{"run_id":"r","agent_id":"a0","access":null}}));
        assert!(!b.runs["r"].crew["a0"].full);
        assert_eq!(Family::of("anthropic"), Family::Anthropic);
        assert_eq!(Family::of("something else"), Family::Neutral);
    }

    #[test]
    fn the_driver_is_kept_apart_from_the_crew_and_the_run_names_its_harness() {
        let b = board(2);
        let r = &b.runs["r"];
        assert_eq!(r.harness, "claude-code");
        let main = r.main.as_ref().unwrap();
        assert_eq!(main.model.as_deref(), Some("claude-opus-5-5"));
        assert_eq!(main.effort.as_deref(), Some("high"));
        assert_eq!(main.family, Family::Anthropic);
        assert_eq!(r.crew.len(), 2);
        assert!(!r.crew.contains_key("main"));
    }

    #[test]
    fn a_milestone_is_new_only_when_it_moves_forward() {
        let mut b = board(1);
        milestone(&mut b, "a0", 1, 4, "Read the code", 5_000);
        // The first record seen is what the agent already had, not news.
        assert_eq!(b.runs["r"].crew["a0"].grew, None);
        milestone(&mut b, "a0", 2, 4, "Make the change", 9_000);
        let m = &b.runs["r"].crew["a0"];
        assert_eq!((m.progress, m.grew), (Some((2, 4)), Some(9_000)));
        assert_eq!(m.label, "Make the change");
        // The same count again, or a smaller one, is not.
        milestone(&mut b, "a0", 2, 4, "Make the change", 12_000);
        milestone(&mut b, "a0", 1, 4, "Read the code", 13_000);
        assert_eq!(b.runs["r"].crew["a0"].grew, Some(9_000));
        // A record that does not add up draws no track at all.
        milestone(&mut b, "a0", 5, 4, "Over", 14_000);
        assert_eq!(b.runs["r"].crew["a0"].progress, None);
        milestone(&mut b, "a0", 0, 0, "", 15_000);
        assert_eq!(b.runs["r"].crew["a0"].progress, None);
        // Milestones for an agent nobody announced change nothing.
        milestone(&mut b, "ghost", 1, 2, "Boo", 16_000);
        assert!(!b.runs["r"].crew.contains_key("ghost"));
    }

    #[test]
    fn a_run_keeps_a_bounded_crew_and_its_text_clipped() {
        let mut b = board(0);
        let long = "x".repeat(10_000);
        for i in 0..MAX_CREW + 40 {
            let id = format!("a{i}");
            b.apply_at(
                &json!({"agent":{"run_id":"r","agent_id":id,"title":long,"model":long,"role":long,"effort":long}}),
                T0,
            );
            start(&mut b, &id, T0 + i as i64);
            if i % 2 == 0 {
                finish(&mut b, &id, true, T0 + 100_000 + i as i64);
            }
        }
        let crew = &b.runs["r"].crew;
        assert_eq!(crew.len(), MAX_CREW);
        // Finished agents go first, the longest finished before the rest.
        assert!(crew.values().filter(|m| m.end.is_none()).count() >= (MAX_CREW + 40) / 2);
        for m in crew.values() {
            for text in [&m.title, &m.model, &m.role, &m.effort] {
                assert_eq!(text.as_ref().unwrap().chars().count(), MAX_TEXT);
            }
        }
        b.apply(&json!({"agent":{"run_id":"r","agent_id":"x".repeat(5_000)}}));
        assert!(
            b.runs["r"]
                .crew
                .keys()
                .all(|k| k.chars().count() <= MAX_TEXT)
        );
    }

    #[tokio::test]
    async fn a_replay_file_is_read_into_the_board_and_a_bad_line_says_so() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("run.jsonl");
        let lines: Vec<String> = replay_lines().iter().map(Value::to_string).collect();
        std::fs::write(&path, lines.join("\n") + "\n\n").unwrap();
        let (tx, mut rx) = mpsc::channel(64);
        read_stream(None, path.to_str().map(str::to_owned), true, &tx)
            .await
            .unwrap();
        drop(tx);
        let mut b = Board::default();
        while let Some(Update::Msg(msg)) = rx.recv().await {
            b.apply_at(&msg, T0);
        }
        assert_eq!(b.runs["r"].crew.len(), 1);
        assert_eq!(b.runs["r"].fill, Some(500));
        std::fs::write(&path, "{\"run\":\n").unwrap();
        let (tx, _rx) = mpsc::channel(1);
        let err = read_stream(None, path.to_str().map(str::to_owned), false, &tx)
            .await
            .unwrap_err();
        assert!(format!("{err:#}").contains("invalid garden record"));
        let missing = read_stream(None, Some("/nonexistent/fern.jsonl".into()), false, &tx).await;
        assert!(format!("{:#}", missing.unwrap_err()).contains("cannot open replay"));
    }
    fn replay_lines() -> Vec<Value> {
        vec![
            json!({"run":{"run_id":"r","harness":"codex","started_ms":T0}}),
            json!({"agent":{"run_id":"r","agent_id":"a0","title":"Read","family":"openai"}}),
            json!({"event":{"run_id":"r","agent_id":"a0","kind":"agent_start","ts_ms":T0,"recv_ms":T0}}),
            json!({"event":{"run_id":"r","agent_id":"main","kind":"usage","harness":"codex","ts_ms":T0,"recv_ms":T0,"fill_pm":500}}),
        ]
    }

    #[test]
    fn the_stream_asks_for_plan_usage_only_for_a_viewer_that_draws_it() {
        let base = format!("{}/stream?after=0", crate::GARDEN_URL);
        assert_eq!(stream_url(None, false).unwrap().as_str(), base);
        assert_eq!(
            stream_url(None, true).unwrap().as_str(),
            format!("{base}&usage=1")
        );
        // A run to follow is asked for last, and whatever its id holds stays inside its own value.
        assert_eq!(
            stream_url(Some("r1"), false).unwrap().as_str(),
            format!("{base}&run=r1")
        );
        let tricky = stream_url(Some("a b&usage=0#x"), true).unwrap();
        assert_eq!(
            tricky.as_str(),
            format!("{base}&usage=1&run=a+b%26usage%3D0%23x")
        );
        assert_eq!(tricky.query_pairs().count(), 3);
        assert!(!View::new(true, true).plans() && full::Full::new(true, true).plans());
    }

    #[test]
    fn both_viewers_can_run_in_a_spawned_task() {
        fn is_send<T: Send>(_: T) {}
        is_send(garden(None, None, String::new()));
        is_send(full_garden(None, None, String::new()));
    }
}
