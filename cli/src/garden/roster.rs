//! A row for each worker. All dimensions are terminal cells in this pane.
use super::{
    Board, CREW, DIM, EMBER, FROND, LINE, MOSS, Member, Run, SECONDARY, SPROUT, Scene, TEXT, fit,
    lines::{Span, cells, clean, clip_ansi, paint, paint_cells, spread},
    palette,
    portraits::{self, Pose},
    scene, scene_size,
};
use crossterm::event::{Event, KeyCode, KeyEventKind, MouseButton, MouseEventKind};
use serde_json::Value;
use std::time::Duration;
use tokio::time::Instant;
use unicode_segmentation::UnicodeSegmentation;

#[derive(Default)]
struct Selection {
    run: String,
    ids: Vec<String>,
    picked: usize,
    first: usize,
    hits: Vec<(usize, usize)>,
    details: bool,
    plans: bool,
    offset: usize,
    max_offset: usize,
    user_selected: bool,
}

impl Selection {
    fn update(&mut self, run: &str, agents: &[(&String, &Member)]) {
        if self.run != run {
            *self = Self {
                run: run.to_owned(),
                plans: self.plans,
                ..Self::default()
            };
        }
        if !self.ids.iter().eq(agents.iter().map(|(id, _)| *id)) {
            let chosen = self.ids.get(self.picked);
            self.picked = agents
                .iter()
                .position(|(key, _)| Some(*key) == chosen)
                .unwrap_or_else(|| self.picked.min(agents.len().saturating_sub(1)));
            self.ids = agents.iter().map(|(id, _)| (*id).clone()).collect();
            self.details &= !agents.is_empty();
        }
        // On attach, completed history should never hide all the live workers.
        if !self.user_selected
            && !self.details
            && let Some(index) = agents.iter().position(|(_, m)| m.end.is_none())
        {
            self.picked = index;
        }
    }

    fn move_by(&mut self, delta: isize) {
        if self.plans || self.details {
            self.offset = self
                .offset
                .saturating_add_signed(delta)
                .min(self.max_offset);
        } else {
            self.user_selected = true;
            self.picked = self
                .picked
                .saturating_add_signed(delta)
                .min(self.ids.len().saturating_sub(1));
        }
    }
    fn input(&mut self, e: Event) {
        match e {
            Event::Key(k) if k.kind != KeyEventKind::Release => match k.code {
                KeyCode::Up => self.move_by(-1),
                KeyCode::Down => self.move_by(1),
                KeyCode::PageUp => self.move_by(-(self.hits.len().max(1) as isize)),
                KeyCode::PageDown => self.move_by(self.hits.len().max(1) as isize),
                KeyCode::Home => self.move_by(isize::MIN),
                KeyCode::End => self.move_by(isize::MAX),
                KeyCode::Char(c @ '1'..='9') if !self.details && !self.plans => {
                    let slot = c as usize - '1' as usize;
                    if slot < self.hits.len() {
                        self.user_selected = true;
                        self.picked = self.first + slot;
                    }
                }
                KeyCode::Enter if !self.plans && !self.ids.is_empty() => {
                    self.user_selected = true;
                    self.details = !self.details;
                    self.offset = 0
                }
                KeyCode::Char('p' | 'P') => {
                    self.plans = !self.plans;
                    self.offset = 0
                }
                KeyCode::Esc => {
                    if self.plans {
                        self.plans = false
                    } else {
                        self.details = false
                    }
                    self.offset = 0;
                }
                _ => {}
            },
            Event::Mouse(m) => match m.kind {
                MouseEventKind::ScrollUp => self.move_by(-1),
                MouseEventKind::ScrollDown => self.move_by(1),
                MouseEventKind::Down(MouseButton::Left) if !self.plans && !self.details => {
                    if let Some(i) = self
                        .hits
                        .iter()
                        .position(|&(start, end)| (start..end).contains(&usize::from(m.row)))
                    {
                        self.user_selected = true;
                        self.picked = self.first + i;
                    }
                }
                _ => {}
            },
            _ => {}
        }
    }
}

pub(super) struct View {
    inks: Vec<String>,
    highlight: String,
    still: bool,
    nav: Selection,
    scene: Scene,
    usage: Option<Value>,
}

impl Member {
    fn job(&self) -> &'static str {
        let name = self
            .specialist
            .as_ref()
            .or(self.role.as_ref())
            .map(|s| clean(s).to_ascii_lowercase())
            .unwrap_or_default();
        match name.as_str() {
            "implementer" | "implementer-hard" => "coder",
            "long-horizon" => "planner",
            "quick-lookup" => "librarian",
            "explore" => "explorer",
            other => crate::workers::specialist_name(other).unwrap_or("worker"),
        }
    }
    fn state(&self) -> (Pose, &'static str, usize) {
        if self.end.is_some() {
            if self.failed {
                (Pose::Failed, "Failed", EMBER)
            } else {
                (Pose::Done, "Done", SPROUT)
            }
        } else if self.waiting.is_some() {
            (Pose::Waiting, "Waiting", SECONDARY)
        } else {
            (Pose::Working, "Working", FROND)
        }
    }
    fn speaking(&self, now: Instant) -> Option<(&str, Instant)> {
        self.speech
            .as_ref()
            .filter(|(_, until)| *until > now)
            .map(|(s, t)| (s.as_str(), *t))
    }
}

struct Clock {
    ms: i64,
    now: Instant,
    wake: Option<Instant>,
}
impl Clock {
    fn at(&mut self, t: Instant) {
        self.wake = Some(self.wake.map_or(t, |old| old.min(t)));
    }
    fn frame(&mut self, m: &Member, still: bool, slot: usize) -> usize {
        if still {
            return 0;
        }
        let age = self.ms.saturating_sub(m.changed).max(0) as u64;
        if m.end.is_some() && age >= 960 {
            return 6;
        }
        self.at(self.now + Duration::from_millis(160 - age % 160));
        (age / 160) as usize + if m.end.is_none() { slot * 3 } else { 0 }
    }
}

/// Adjust height once per pane. The first three visible rows get ample portrait space.
fn capacity(width: usize, height: usize, count: usize) -> usize {
    let minimum = if width < 38 || height < 18 {
        4
    } else if height < 30 {
        6
    } else {
        9
    };
    count.min((height / minimum).max(1))
}

fn track(done: u64, total: u64, room: usize, color: usize) -> Vec<Span> {
    let count = format!("{done}/{total}");
    let n = room.saturating_sub(count.len() + 2);
    let mut line = vec![Span::new(count, TEXT)];
    if n >= 3 && total > 0 {
        let filled = ((done as u128 * n as u128) / total as u128).min(n as u128) as usize;
        line.push(Span::gap(2));
        line.push(Span::new("⠶".repeat(filled), color));
        line.push(Span::new("⠒".repeat(n - filled), MOSS));
    }
    line
}
fn field(s: Option<&str>) -> String {
    s.map(clean)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Unreported".into())
}
fn counts(agents: &[(&String, &Member)]) -> String {
    let mut n = [0; 4];
    for (_, m) in agents {
        n[match m.state().0 {
            Pose::Working => 0,
            Pose::Waiting => 1,
            Pose::Done => 2,
            Pose::Failed => 3,
        }] += 1;
    }
    n.into_iter()
        .zip(["working", "waiting", "done", "failed"])
        .filter(|(n, _)| *n > 0)
        .map(|(n, s)| format!("{n} {s}"))
        .collect::<Vec<_>>()
        .join(" · ")
}

struct Row<'a> {
    id: &'a str,
    member: &'a Member,
    index: usize,
    chosen: bool,
    cols: usize,
    height: usize,
}

impl View {
    pub(super) fn new(still: bool, rgb: bool) -> Self {
        let inks = palette(rgb);
        let highlight = inks[LINE].replacen("[38;", "[48;", 1);
        Self {
            inks,
            highlight,
            still,
            nav: Selection::default(),
            scene: Scene::default(),
            usage: None,
        }
    }
    pub(super) fn input(&mut self, e: Event) {
        self.nav.input(e)
    }
    pub(super) fn learn(&mut self, msg: &Value) {
        if let Some(v) = msg.get("usage").filter(|v| v.is_object())
            && v["rows"].as_array().is_none_or(|r| r.len() <= 256)
            && v.to_string().len() <= 65536
        {
            self.usage = Some(v.clone());
        }
    }
    fn line(&self, s: &[Span], cols: usize) -> String {
        paint(s, &self.inks, cols)
    }
    fn text(&self, s: &str, ink: usize, cols: usize) -> String {
        self.line(&[Span::new(fit(s, cols), ink)], cols)
    }

    fn row(&self, row: Row<'_>, clock: &mut Clock) -> Vec<String> {
        let Row {
            id,
            member: m,
            index,
            chosen,
            cols,
            height,
        } = row;
        let color = CREW + index % 8;
        let (pose, word, tone) = m.state();
        let job = m.job();
        let mut title = job.to_owned();
        title[..1].make_ascii_uppercase();
        let edge = if cols >= 20 { 2 } else { 0 };
        let inner = cols.saturating_sub(edge + usize::from(cols >= 20));
        let art = if cols >= 42 && height >= 6 {
            let portion = if height >= 22 { cols / 3 } else { cols / 4 };
            portion.min(54).min((height - 1) * 3)
        } else {
            0
        };
        let portrait = art > 0;
        let headroom = if portrait && height >= 9 {
            2
        } else {
            usize::from(height >= 5)
        };
        // Keep a single portrait beside its text even in a tall standalone terminal.
        let body = height - headroom;
        let image_h = if portrait {
            body.min(art.div_ceil(2))
        } else {
            body
        };
        let inset = (body - image_h) / 2;
        let gap = if portrait { art + 2 } else { 0 };
        let room = inner.saturating_sub(gap);
        let mut name = vec![Span::new(&title, color)];
        let short = clean(id);
        if room >= 27 {
            name.push(Span::new(format!("  {}", fit(&short, 10)), DIM));
        }
        let mut state = vec![Span::new(word, tone)];
        if m.full {
            if room < 16 {
                state.clear()
            } else {
                state.push(Span::gap(1))
            }
            state.push(Span::new("! full", EMBER));
        }
        let mut lines = vec![spread(&name, &state, room)];
        let task = clean(m.title.as_deref().unwrap_or_default());
        let step = clean(&m.label);
        let status = m
            .problem
            .or(m.waiting.as_deref())
            .filter(|s| !s.is_empty())
            .unwrap_or(&step);
        if !task.is_empty() {
            lines.push(vec![Span::new(&task, TEXT)])
        }
        if !status.is_empty() && *status != task && (lines.len() < 2 || image_h >= 5) {
            lines.push(vec![Span::new(status, SECONDARY)]);
        }
        if let Some((done, total)) = m.progress {
            lines.push(track(done, total, room, color));
        }
        if chosen && let Some(model) = m.model.as_deref() {
            lines.push(vec![Span::new(clean(model), SECONDARY)]);
        }
        let space = usize::from(image_h > lines.len() * 2 && portrait);
        let top = inset + headroom + image_h.saturating_sub(lines.len() * (space + 1) - space) / 2;
        let sprite = if portrait {
            let frame = clock.frame(m, self.still, index);
            portraits::draw(job, pose, frame, art, image_h, color)
        } else {
            Vec::new()
        };
        let speech = m.speaking(clock.now);
        if let Some((_, expiry)) = speech {
            clock.at(expiry);
        }
        let mut out = Vec::with_capacity(height);
        for y in 0..height {
            let mut s = String::new();
            if chosen {
                s.push_str(&self.highlight);
                // Clear to the pane edge in the selection shade, without printing the last cell.
                s.push_str("\x1b[K");
            }
            if edge != 0 {
                s.push_str(if chosen { &self.inks[color] } else { "" });
                s.push_str(if chosen { "▎ " } else { "  " });
            }
            if y < inset + headroom {
                if y >= inset
                    && let Some((text, _)) = speech
                {
                    if y == inset {
                        let bubble = if headroom == 2 {
                            format!("╭ {} ╮", fit(text, inner.saturating_sub(4)))
                        } else {
                            format!("{} › {text}", fit(&short, 10))
                        };
                        s.push_str(&self.text(&bubble, color, inner));
                    } else {
                        let len = (cells(text) + 4).min(inner);
                        let tip = (art / 2).min(len.saturating_sub(2));
                        s.push_str(&self.text(
                            &format!(
                                "╰{}╱{}╯",
                                "─".repeat(tip.saturating_sub(1)),
                                "─".repeat(len.saturating_sub(tip + 2))
                            ),
                            color,
                            inner,
                        ));
                    }
                }
            } else {
                if let Some(pixels) = sprite.get(y - headroom - inset) {
                    let end = pixels
                        .iter()
                        .rposition(|(_, c)| *c != ' ')
                        .map_or(0, |p| p + 1);
                    s.push_str(&paint_cells(pixels, &self.inks));
                    s.push_str(&" ".repeat(gap.saturating_sub(end)));
                }
                if headroom == 0
                    && y == 1
                    && let Some((text, _)) = speech
                {
                    s.push_str(&self.text(&format!("{} › {text}", fit(&short, 10)), color, room));
                } else if let Some(n) = y.checked_sub(top)
                    && n % (space + 1) == 0
                    && let Some(line) = lines.get(n / (space + 1))
                {
                    s.push_str(&self.line(line, room));
                }
            }
            if chosen {
                s.push_str("\x1b[49m");
            }
            out.push(s);
        }
        out
    }
    fn empty(
        &mut self,
        id: &str,
        run: &Run,
        cols: usize,
        height: usize,
        clock: &mut Clock,
    ) -> Vec<String> {
        let mut screen = vec![String::new(); height];
        if let Some(size) = scene_size(cols, height) {
            let (w, h) = scene::SIZES[size];
            let top = (height - h) / 2;
            let left = (cols - w) / 2;
            let rows = self.scene.show(id, run, size, self.still, clock.now);
            for (i, spans) in rows.iter().enumerate() {
                let mut row = vec![Span::new(
                    if i + 2 == h {
                        "⠉".repeat(left)
                    } else {
                        " ".repeat(left)
                    },
                    MOSS,
                )];
                row.extend(spans.iter().map(|(color, value)| Span::new(value, *color)));
                if i + 2 == h {
                    row.push(Span::new("⠉".repeat(cols - left - w), MOSS))
                }
                screen[top + i] = paint(&row, &self.inks, cols);
            }
            if let Some(t) = self.scene.due {
                clock.at(t)
            }
        }
        screen
    }

    fn page(&mut self, mut lines: Vec<String>, height: usize) -> Vec<String> {
        self.nav.max_offset = lines.len().saturating_sub(height);
        self.nav.offset = self.nav.offset.min(self.nav.max_offset);
        lines.drain(..self.nav.offset);
        lines.truncate(height);
        lines.resize(height, String::new());
        lines
    }

    pub(super) fn render(
        &mut self,
        board: &Board,
        attach: Option<&str>,
        cols: usize,
        rows: usize,
        note: &str,
        ms: i64,
    ) -> (Vec<String>, Option<Instant>) {
        if cols == 0 || rows == 0 {
            return (vec![], None);
        }
        let mut clock = Clock {
            ms,
            now: Instant::now(),
            wake: None,
        };
        let id = attach.unwrap_or(&board.current);
        let blank = Run::default();
        let run = board.runs.get(id).unwrap_or(&blank);
        let mut agents: Vec<_> = run
            .crew
            .iter()
            .filter(|(_, m)| m.started.is_some())
            .collect();
        agents.sort_by_key(|(key, m)| (m.first_start.or(m.started), *key));
        self.nav.update(id, &agents);
        self.nav.hits.clear();
        let count = agents.len();
        let header = if rows >= 8 { 3 } else { usize::from(rows >= 3) };
        let footer = usize::from(rows >= 5);
        let body = rows - header - footer;
        let n = capacity(cols, body, count);
        let pick = self.nav.picked;
        let first = self
            .nav
            .first
            .max((pick + 1).saturating_sub(n))
            .min(pick)
            .min(count - n);
        self.nav.first = first;
        let all_full = agents.iter().filter(|(_, m)| m.full).count();
        let failures = agents.iter().filter(|(_, m)| m.failed).count();
        let range = if count > n {
            format!("  {}-{}/{count}", first + 1, first + n)
        } else {
            String::new()
        };
        let summary = if count == 0 {
            if board.runs.contains_key(id) {
                "Waiting for workers"
            } else {
                "Waiting for a session"
            }
            .to_owned()
        } else {
            counts(&agents)
        };
        let mut screen = Vec::with_capacity(rows);
        let inner = cols.saturating_sub(1);
        let mut right = Vec::new();
        if let Some(fill) = run.fill.filter(|_| cols >= 32) {
            right.push(Span::new(
                format!("{}% context", (fill + 5) / 10),
                SECONDARY,
            ));
        }
        if all_full > 0 {
            if cols < 42 {
                right.clear()
            }
            right.push(Span::new(format!("  {all_full} ! full"), EMBER));
        }
        if header > 0 {
            let left = [
                Span::new(" ⢞⡳ fern", FROND),
                Span::new(if cols >= 30 { &range } else { "" }, SECONDARY),
            ];
            if cols <= 14 && all_full > 0 {
                screen.push(self.text("! full", EMBER, cols))
            } else {
                screen.push(self.line(&spread(&left, &right, inner), cols));
            }
        }
        if header == 3 {
            let mut label = if self.nav.plans {
                "Plans".to_owned()
            } else if self.nav.details {
                "Worker details".to_owned()
            } else {
                summary
            };
            let mut tail = Vec::new();
            if failures > 0 && (cols < 50 || count > n || self.nav.details || self.nav.plans) {
                let warning = format!("{failures} failed");
                if label == warning {
                    label = "Crew".to_owned()
                } else if let Some(remaining) = label.strip_suffix(&format!(" · {warning}")) {
                    label = remaining.to_owned()
                }
                tail.push(Span::new(warning, EMBER));
            }
            if count > n && cols < 30 {
                tail.push(Span::new(&range, SECONDARY))
            }
            screen.push(self.line(
                &spread(&[Span::new(format!(" {label}"), TEXT)], &tail, inner),
                cols,
            ));
            screen.push(self.text(&"─".repeat(cols), LINE, cols));
        }
        if self.nav.plans {
            let mut table = Vec::new();
            if let Some(usage) = &self.usage {
                table = crate::commands::plan_lines(usage, cols.saturating_sub(2), ms)
                    .into_iter()
                    .map(|row| format!(" {}", clip_ansi(&row, inner)))
                    .collect();
                if !table.is_empty() {
                    clock.at(clock.now + Duration::from_secs(15))
                }
            }
            if table.is_empty() {
                table.push(self.text(" Plan usage unavailable", SECONDARY, cols))
            }
            screen.extend(self.page(table, body));
        } else if self.nav.details && count > 0 {
            let (key, m) = agents[pick];
            let mut lines = self.row(
                Row {
                    id: key,
                    member: m,
                    index: pick,
                    chosen: true,
                    cols,
                    height: body.saturating_sub(8).clamp(6, 21),
                },
                &mut clock,
            );
            for (label, value) in [
                ("Worker", clean(key)),
                ("Role", field(m.role.as_deref())),
                ("Task", field(m.title.as_deref())),
                ("State", m.state().1.into()),
                ("Problem", m.problem.unwrap_or_default().into()),
                ("Waiting on", m.waiting.clone().unwrap_or_default()),
                ("Model", field(m.model.as_deref())),
                ("Effort", field(m.effort.as_deref())),
                (
                    "Access",
                    if m.full {
                        "! full".into()
                    } else {
                        "Standard".into()
                    },
                ),
                ("Milestone", field(Some(&m.label))),
                ("Run", clean(id)),
            ] {
                if value.is_empty() {
                    continue;
                }
                let line = format!(" {label}  {value}");
                let mut piece = String::new();
                for cluster in line.graphemes(true) {
                    if cells(&piece) + cells(cluster) > cols {
                        lines.push(self.text(&piece, SECONDARY, cols));
                        piece.clear();
                    }
                    piece.push_str(cluster);
                }
                lines.push(self.text(
                    &piece,
                    if m.full && label == "Access" {
                        EMBER
                    } else {
                        SECONDARY
                    },
                    cols,
                ));
            }
            screen.extend(self.page(lines, body));
        } else if count == 0 {
            screen.extend(self.empty(id, run, cols, body, &mut clock));
        } else {
            for (slot, &(key, m)) in agents[first..first + n].iter().enumerate() {
                let height = (slot + 1) * body / n - slot * body / n;
                let index = first + slot;
                self.nav.hits.push((screen.len(), screen.len() + height));
                screen.extend(self.row(
                    Row {
                        id: key,
                        member: m,
                        index,
                        chosen: pick == index,
                        cols,
                        height,
                    },
                    &mut clock,
                ));
            }
        }
        if footer > 0 {
            let hint = if self.nav.plans || self.nav.details {
                "esc back · ↑↓ scroll · q quit"
            } else if count == 0 {
                "p plans · q quit"
            } else if cols < 48 {
                "↑↓ select · enter · p · q"
            } else {
                "↑↓ select · enter details · p plans · q quit"
            };
            let status = clean(note);
            let status = if status.starts_with("replayed ") {
                "replayed"
            } else {
                &status
            };
            let right = if status.is_empty() {
                Vec::new()
            } else {
                vec![Span::new(fit(status, inner), SECONDARY)]
            };
            screen.push(self.line(
                &spread(&[Span::new(format!(" {hint}"), SECONDARY)], &right, inner),
                cols,
            ));
        }
        (screen, clock.wake)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::garden::testing::{T0, board, fill, finish, milestone, start};
    use crossterm::event::{KeyEvent, KeyModifiers, MouseEvent};
    use serde_json::json;

    fn visible(lines: &[String]) -> Vec<String> {
        let ansi = regex::Regex::new(r"\x1b\[[0-9;]*[mK]").unwrap();
        lines
            .iter()
            .map(|r| ansi.replace_all(r, "").into_owned())
            .collect()
    }
    fn key(view: &mut View, c: KeyCode) {
        view.input(Event::Key(KeyEvent::new(c, KeyModifiers::NONE)));
    }
    fn say(b: &mut Board, id: &str, s: &str) {
        b.apply_at(
            &json!({"speech":{"run_id":"r","agent_id":id,"text":s,"ts_ms":T0+3000}}),
            T0 + 3000,
        );
    }

    #[test]
    fn real_and_small_panes_keep_every_cell_inside_the_view() {
        for n in [0, 1, 2, 3, 8, 15] {
            let mut b = board(n);
            fill(&mut b, 370, T0 + 20_000);
            if n > 0 {
                b.apply(&json!({"agent":{"run_id":"r","agent_id":"a0","title":"宽🙂\u{1b}[31m \u{202e}task".repeat(20),"access":"full"}}));
                milestone(&mut b, "a0", 1, 3, "one", T0 + 20_000);
                say(&mut b, "a0", "A long line about an important issue.");
            }
            for (w, h) in [
                (1, 1),
                (6, 3),
                (12, 6),
                (19, 4),
                (20, 5),
                (24, 7),
                (28, 10),
                (40, 12),
                (48, 20),
                (70, 32),
                (82, 40),
                (103, 52),
                (160, 55),
            ] {
                let mut v = View::new(true, w % 2 == 0);
                for event in [None, Some(KeyCode::Enter), Some(KeyCode::Char('p'))] {
                    if let Some(k) = event {
                        key(&mut v, k)
                    }
                    let (rows, _) = v.render(&b, None, w, h, "", T0 + 20_000);
                    let draw = visible(&rows);
                    assert_eq!(draw.len(), h);
                    for row in &draw {
                        assert!(cells(row) <= w, "{n} workers {w}x{h} {row:?}");
                        assert!(!row.contains(['\u{1b}', '\u{202e}']));
                    }
                    if n > 0 && w >= 6 {
                        assert!(draw.join("\n").contains("! full"), "{draw:?}")
                    }
                    if n == 3 && w >= 70 && event.is_none() {
                        let text = draw.join("\n");
                        for s in [
                            "3 working",
                            "37% context",
                            "1/3",
                            "Review the diff",
                            "Find the timer API",
                        ] {
                            assert!(text.contains(s), "missing {s}")
                        }
                        assert_eq!(text.matches("37%").count(), 1);
                        assert!(!text.contains("Plans"));
                        assert!(draw.iter().any(|row| cells(row) == w));
                    }
                }
            }
        }
    }

    #[tokio::test(start_paused = true)]
    async fn speech_expires_on_the_clock_in_reduced_motion_without_moving_rows() {
        let mut b = board(3);
        let mut v = View::new(true, true);
        let draw = |view: &mut View, b: &Board| view.render(b, None, 82, 40, "", T0 + 3000);
        let (before, wake) = draw(&mut v, &b);
        assert!(wake.is_none());
        say(&mut b, "a0", "First.");
        say(&mut b, "a1", "Second.");
        say(&mut b, "a0", "Latest.");
        let (s, wake) = draw(&mut v, &b);
        let text = s.join("\n");
        assert!(text.contains("Latest.") && text.contains("Second.") && !text.contains("First."));
        assert_eq!(wake, Some(Instant::now() + Duration::from_secs(4)));
        tokio::time::advance(Duration::from_secs(2)).await;
        say(&mut b, "a0", "Latest.");
        assert_eq!(draw(&mut v, &b).1, wake);
        tokio::time::advance(Duration::from_secs(2)).await;
        assert_eq!(draw(&mut v, &b), (before, None));
    }

    #[test]
    fn compact_speech_identifies_the_worker_without_changing_the_selection() {
        let mut b = board(3);
        let mut v = View::new(true, false);
        say(&mut b, "a1", "Found the bug.");
        for (w, h) in [(38, 16), (48, 22)] {
            let rows = v.render(&b, None, w, h, "", T0 + 3000).0;
            assert!(visible(&rows).join("\n").contains("a1 › Found the bug."));
            assert_eq!(v.nav.ids[v.nav.picked], "a0");
        }
    }

    #[test]
    fn a_waiting_worker_can_speak_finish_and_resume_in_its_original_place() {
        let mut b = board(3);
        let mut v = View::new(true, false);
        b.apply(&json!({"agent":{"run_id":"r","agent_id":"a1","specialist":"profiler"}}));
        b.apply(&json!({"worker_state":{"run_id":"r","agent_id":"a1","state":"waiting","reason":"Awaiting logs","ts_ms":T0+2100}}));
        say(&mut b, "a1", "Waiting here.");
        let draw =
            |v: &mut View, b: &Board| v.render(b, None, 103, 52, "", T0 + 500_000).0.join("\n");
        let s = draw(&mut v, &b);
        for phrase in ["Profiler", "Waiting here.", "Awaiting logs", "1 waiting"] {
            assert!(s.contains(phrase), "{phrase}")
        }
        key(&mut v, KeyCode::Char('2'));
        finish(&mut b, "a1", true, T0 + 3500);
        let s = draw(&mut v, &b);
        assert!(s.contains("Done") && !s.contains("Waiting here."));
        start(&mut b, "a1", T0 + 4000);
        say(&mut b, "a1", "Stale.");
        b.apply(&json!({"worker_state":{"run_id":"other","agent_id":"a1","state":"waiting"}}));
        let s = draw(&mut v, &b);
        assert!(s.contains("3 working") && !s.contains("Stale."));
        assert_eq!(v.nav.ids[v.nav.picked], "a1");
        assert_eq!(v.nav.picked, 1);
        assert_eq!(b.runs.len(), 1);
    }

    #[test]
    fn scrolling_and_clicking_preserve_access_and_failure_warnings() {
        let mut b = board(15);
        let mut v = View::new(true, false);
        b.apply(&json!({"agent":{"run_id":"r","agent_id":"a14","access":"full"}}));
        finish(&mut b, "a12", false, T0 + 30_000);
        let draw = |v: &mut View| v.render(&b, None, 70, 32, "", T0 + 40_000).0.join("\n");
        let s = draw(&mut v);
        assert!(s.contains("! full") && s.contains("1 failed"));
        key(&mut v, KeyCode::End);
        draw(&mut v);
        assert_eq!(v.nav.ids[v.nav.picked], "a14");
        v.input(Event::Mouse(MouseEvent {
            kind: MouseEventKind::Down(MouseButton::Left),
            column: 6,
            row: 4,
            modifiers: KeyModifiers::NONE,
        }));
        assert_eq!(v.nav.picked, v.nav.first);
        key(&mut v, KeyCode::Enter);
        assert!(draw(&mut v).contains("Worker details"));
        key(&mut v, KeyCode::Char('p'));
        assert!(draw(&mut v).contains("Plans"));
        key(&mut v, KeyCode::Esc);
        assert!(draw(&mut v).contains("Worker details"));
        key(&mut v, KeyCode::Esc);
        assert!(draw(&mut v).contains("1 failed"));
    }
}
