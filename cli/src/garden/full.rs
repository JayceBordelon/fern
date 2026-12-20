//! The full pane: the header and its rule, the crew's tracks over the garden, the plan usage table and a footer.
//! The scene grows with the pane. Each agent has a station and a track.
use super::{
    Board, DAY, DIM, EMBER, FROND, LINE, LINGER, MOSS, Run, SECONDARY, SPROUT, Scene, Surface,
    TEXT,
    crew::{self, CREW_MS, Mate, Need, State, Station, Yard},
    fit,
    legend::{Badge, SEPARATOR, Span, badge_runs, cells, clean, legend_of, width},
    palette, scene, scene_size,
};
use serde_json::Value;
use std::{collections::BTreeMap, time::Duration};
use tokio::time::Instant;
use unicode_width::UnicodeWidthChar;

/// A cell of gutter either side of the header, its rule, the plan table and the footer.
const GUTTER: usize = 1;
/// The header and its rule take this many rows.
const HEADER_ROWS: usize = 2;
/// How often the plan table's reset times are looked at again.
const PLANS_MS: i64 = 15_000;
/// The most plan usage taken in, in rows and in bytes. A provider reports a few rows of a few words.
const MAX_USAGE_ROWS: usize = 256;
const MAX_USAGE_BYTES: usize = 64 * 1024;
/// The ground the scene stands on, drawn out to the sides of the pane for the friends to stand on.
const GROUND: char = '⠉';

pub(super) struct Full {
    palette: Vec<String>,
    scene: Scene,
    still: bool,
    /// Stable colors for the first eight workers on each run.
    colors: BTreeMap<(String, String), usize>,
    usage: Option<Value>,
}
impl Full {
    pub(super) fn new(still: bool, rgb: bool) -> Self {
        Self {
            palette: palette(rgb),
            scene: Scene::default(),
            still,
            colors: BTreeMap::new(),
            usage: None,
        }
    }
}
impl Surface for Full {
    fn plans(&self) -> bool {
        true
    }
    fn learn(&mut self, msg: &Value) {
        if let Some(usage) = msg.get("usage").filter(|u| u.is_object())
            && usage["rows"]
                .as_array()
                .is_none_or(|rows| rows.len() <= MAX_USAGE_ROWS)
            && usage.to_string().len() <= MAX_USAGE_BYTES
        {
            self.usage = Some(usage.clone());
        }
    }
    fn replaying(&self, file: &str) -> String {
        format!("replaying {file}")
    }
    fn replayed(&self, file: &str) -> String {
        format!("replayed {file} · q to quit")
    }
    fn render(
        &mut self,
        board: &Board,
        attach: Option<&str>,
        cols: usize,
        rows: usize,
        note: &str,
        ms: i64,
    ) -> (Vec<String>, Option<Instant>) {
        self.frame(board, attach, cols, rows, note, ms)
    }
}

/// What one frame draws: a run as of one moment, in a pane `cols` wide.
#[derive(Clone, Copy)]
struct Pane<'a> {
    id: &'a str,
    run: &'a Run,
    cols: usize,
    ms: i64,
}

/// The soonest moment something is due.
struct Wake {
    now: Instant,
    at: Option<Instant>,
}
impl Wake {
    fn within(&mut self, ms: i64) {
        self.by(self.now + Duration::from_millis(ms.clamp(0, DAY) as u64));
    }
    fn by(&mut self, at: Instant) {
        self.at = Some(self.at.map_or(at, |soonest| soonest.min(at)));
    }
}

/// The text of `text` that fits `room` cells, and whether any was left out for want of room.
fn cut(text: &str, room: usize) -> (String, bool) {
    let mut out = String::new();
    let mut used = 0;
    let mut clipped = false;
    for c in text.chars().filter(|c| !c.is_control()) {
        let w = c.width().unwrap_or(0);
        if used + w > room {
            clipped = true;
            break;
        }
        out.push(c);
        used += w;
    }
    // Marks that join the cell before them can make the whole wider than its letters.
    while cells(&out) > room && out.pop().is_some() {
        clipped = true;
    }
    (out, clipped)
}

/// A line of spans as one row of ANSI, cut at `cols`. Each span is its own color, and blanks need none.
fn paint(spans: &[Span], ink: &[String], cols: usize) -> String {
    let mut out = String::new();
    let mut used = 0;
    let mut last = None;
    for span in spans {
        let room = cols.saturating_sub(used);
        if room == 0 {
            break;
        }
        let (kept, clipped) = cut(&span.text, room);
        let shown = cells(&kept);
        if shown > 0 {
            if let Some(i) = span.ink.filter(|i| last != Some(*i))
                && let Some(code) = ink.get(i)
            {
                out.push_str(code);
                last = Some(i);
            }
            out.push_str(&kept);
            used += shown;
        }
        if clipped {
            break;
        }
    }
    out
}

/// A row of scene cells as ANSI, its trailing blanks dropped.
fn paint_cells(row: &[(usize, char)], ink: &[String]) -> String {
    let end = row
        .iter()
        .rposition(|(_, c)| *c != ' ')
        .map_or(0, |i| i + 1);
    let mut out = String::new();
    let mut last = usize::MAX;
    for &(i, c) in &row[..end] {
        if c != ' ' && i != last {
            out.push_str(ink.get(i).map_or("", String::as_str));
            last = i;
        }
        out.push(c);
    }
    out
}

/// Text that already carries SGR escapes, cut at `room` cells. Anything else that is not text goes.
fn clip_ansi(text: &str, room: usize) -> String {
    let mut out = String::new();
    let mut used = 0;
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\x1b' && chars.peek() == Some(&'[') {
            chars.next();
            let mut params = String::new();
            let mut last = None;
            for n in chars.by_ref() {
                last = Some(n);
                if ('@'..='~').contains(&n) {
                    break;
                }
                params.push(n);
            }
            if last == Some('m') && params.chars().all(|d| d.is_ascii_digit() || d == ';') {
                out.push_str(&format!("\x1b[{params}m"));
            }
            continue;
        }
        if c.is_control() {
            continue;
        }
        let w = c.width().unwrap_or(0);
        if used + w > room {
            break;
        }
        out.push(c);
        used += w;
    }
    out
}

/// `left` and `right` on one line of `room` cells, `right` against the edge and `left` cut to leave a cell
/// between them.
fn spread(left: &[Span], right: &[Span], room: usize) -> Vec<Span> {
    let space = room.saturating_sub(width(right) + usize::from(!right.is_empty()));
    let mut out = Vec::new();
    let mut used = 0;
    for span in left {
        let text = fit(&span.text, space.saturating_sub(used));
        if text.is_empty() {
            break;
        }
        used += cells(&text);
        let cut = text != span.text;
        out.push(Span {
            text,
            ink: span.ink,
        });
        if cut {
            break;
        }
    }
    out.push(Span::gap(room.saturating_sub(used + width(right))));
    out.extend_from_slice(right);
    out
}

/// What the footer says about the signals this run does not send.
fn note_of(run: Option<&Run>, id: &str) -> String {
    let Some(run) = run else {
        return "waiting for a session · start one with fern".into();
    };
    let id = clean(id);
    let Some(main) = &run.main else {
        return format!("{id} · waiting for its driver");
    };
    match run.fill {
        None => format!(
            "{} has not reported a context window for {} yet, so the fern stays a shrub",
            clean(&run.harness),
            main.model
                .as_deref()
                .map(clean)
                .filter(|m| !m.is_empty())
                .unwrap_or_else(|| "this model".into()),
        ),
        Some(fill) => format!("{id} · {}% full", (fill + 5) / 10),
    }
}

/// The header: the small gardener and the name, the driver's badge, and the board in life-stage counts at the right.
fn header(run: &Run, cards: &[Mate], cols: usize) -> Vec<Span> {
    let mut parts: Vec<Span> = Vec::new();
    for (state, word, ink) in [
        (State::Working, "unfurling", SECONDARY),
        (State::Done, "frond", SPROUT),
        (State::Failed, "wilted", EMBER),
    ] {
        let n = cards.iter().filter(|c| c.state == state).count();
        if n > 0 {
            if !parts.is_empty() {
                parts.push(Span::new(SEPARATOR, SECONDARY));
            }
            parts.push(Span::new(format!("{n} {word}"), ink));
        }
    }
    if parts.is_empty() {
        parts.push(Span::new("dormant", DIM));
    }
    let left = vec![
        Span::gap(GUTTER),
        Span::new("⢞⡳", FROND),
        Span::gap(1),
        Span::new("fern", TEXT),
    ];
    let inner = cols.saturating_sub(GUTTER);
    let Some(main) = &run.main else {
        return spread(&left, &parts, inner);
    };
    let text = |s: &Option<String>| s.as_deref().map(clean).filter(|s| !s.is_empty());
    let driver = Badge {
        family: main.family,
        model: text(&main.model),
        effort: text(&main.effort),
        ..Badge::default()
    };
    let room = inner.saturating_sub(width(&left) + 2 + width(&parts) + 1);
    let mut line = left;
    if room >= 2 {
        line.push(Span::gap(2));
        line.extend(badge_runs(&driver, FROND, room));
        line.extend(context_of(run.fill, &driver, room));
    }
    spread(&line, &parts, inner)
}

/// How full the driver's context window is, after its badge, once the whole badge and this fit in `room` cells.
/// The compact header says it, and here the fern does too, so it only comes when there is room to spare.
fn context_of(fill: Option<u64>, driver: &Badge, room: usize) -> Vec<Span> {
    let Some(fill) = fill else {
        return Vec::new();
    };
    let percent = format!("{}%", (fill + 5) / 10);
    let badge = width(&badge_runs(driver, FROND, room.max(1000)));
    for word in [" context", ""] {
        let tail = [
            Span::new(SEPARATOR, DIM),
            Span::new(percent.clone(), SECONDARY),
            Span::new(word, DIM),
        ];
        if badge + width(&tail) <= room {
            return tail.to_vec();
        }
    }
    Vec::new()
}

fn rule(cols: usize) -> Vec<Span> {
    vec![
        Span::gap(GUTTER),
        Span::new("─".repeat(cols.saturating_sub(2 * GUTTER)), LINE),
    ]
}

/// `rows` with blank rows over them up to `height`: the garden stands on the bottom of the body.
fn grounded(rows: Vec<String>, height: usize) -> Vec<String> {
    let mut out = vec![String::new(); height.saturating_sub(rows.len())];
    out.extend(rows);
    out
}

/// Puts the friends on the scene's ground, in the two rows over its mound line. A friend's cell takes the scene's,
/// but the big gardener, who is the only one in frond green, stays in front.
fn stand_on(grid: &mut [Vec<(usize, char)>], yard: &Yard) {
    let rows = grid.len();
    if rows < 4 {
        return;
    }
    for (row, at) in [(0, rows - 4), (1, rows - 3)] {
        for (col, cell) in grid[at].iter_mut().enumerate() {
            if let Some((c, ink)) = yard.cell(row, col)
                && (cell.0 != FROND || cell.1 == ' ')
            {
                *cell = (ink, c);
            }
        }
    }
}

/// `text` in the middle of a row of cells with a blank cell kept at each side, as a caption in the soil.
fn centered(row: &mut [(usize, char)], text: &str) {
    let len = text.chars().count().min(row.len());
    let start = (row.len() - len) / 2;
    if start > 0 {
        row[start - 1] = (DIM, ' ');
    }
    if let Some(cell) = row.get_mut(start + len) {
        *cell = (DIM, ' ');
    }
    for (cell, c) in row[start..start + len].iter_mut().zip(text.chars()) {
        *cell = (DIM, c);
    }
}

impl Full {
    fn line(&self, spans: &[Span], cols: usize) -> String {
        paint(spans, &self.palette, cols)
    }

    /// The pane for a board, `rows` rows of `cols` cells and when it next has something due.
    fn frame(
        &mut self,
        board: &Board,
        attach: Option<&str>,
        cols: usize,
        rows: usize,
        note: &str,
        ms: i64,
    ) -> (Vec<String>, Option<Instant>) {
        if cols == 0 || rows == 0 {
            return (Vec::new(), None);
        }
        let mut wake = Wake {
            now: Instant::now(),
            at: None,
        };
        let id = attach.unwrap_or(&board.current);
        let run = board.runs.get(id);
        let blank = Run::default();
        let r = run.unwrap_or(&blank);

        // The friends: every agent running or finished within the linger time, oldest first, each in its own color.
        let mut cards: Vec<Mate> = r
            .crew
            .iter()
            .filter(|(_, m)| m.end.is_none_or(|end| ms < end.saturating_add(LINGER)))
            .filter_map(|(key, m)| Mate::of(key, m))
            .collect();
        cards.sort_by(|a, b| a.start.cmp(&b.start).then_with(|| a.id.cmp(&b.id)));
        let heading = self.line(&header(r, &cards, cols), cols);
        let leaves = crew::leave_times(&cards, cols);
        for (card, at) in cards.iter().zip(&leaves) {
            if let Some(end) = card.finished.filter(|_| card.state != State::Working) {
                for due in [*at, end.saturating_add(LINGER)] {
                    if due > ms {
                        wake.within(due.saturating_sub(ms));
                    }
                }
            }
        }

        // Count everyone in the header. Only visible workers reserve a color.
        let mut leaves = leaves.into_iter();
        cards.retain(|card| {
            let at = leaves.next().unwrap();
            card.state == State::Working || ms < at
        });
        let count = cards.len().min(crew::CREW_MAX);
        self.colors.retain(|(run, agent), _| {
            if run == id {
                cards[..count].iter().any(|card| &card.id == agent)
            } else {
                board.runs.contains_key(run)
            }
        });
        crew::assign(&mut self.colors, id, &mut cards[..count]);
        let mates: Vec<_> = cards.iter().collect();
        let section = self.section(cols, rows, ms);
        if !section.is_empty() {
            wake.within(PLANS_MS);
        }
        let height = rows.saturating_sub(1 + section.len()).max(1);
        let body = height.saturating_sub(HEADER_ROWS).max(1);
        let mut screen = vec![heading, self.line(&rule(cols), cols)];
        let pane = Pane {
            id,
            run: r,
            cols,
            ms,
        };
        screen.extend(self.body(&pane, &mates, body, &mut wake));
        screen.truncate(height);
        screen.resize(height, String::new());
        screen.extend(section);
        let said = if note.is_empty() {
            note_of(run, id)
        } else {
            clean(note)
        };
        let footer = Span::new(fit(&format!(" {said}"), cols), DIM);
        screen.push(self.line(&[footer], cols));
        screen.truncate(rows);
        (screen, wake.at)
    }

    /// The rows under the garden for the plan usage: its heading and the same table as `fern status`. Only while
    /// the garden keeps room for its scene.
    fn section(&self, cols: usize, rows: usize, ms: i64) -> Vec<String> {
        let Some(usage) = &self.usage else {
            return Vec::new();
        };
        let table = crate::commands::plan_lines(usage, cols.saturating_sub(2 * GUTTER), ms);
        let taken = table.len() + 1;
        let left = rows.saturating_sub(1 + taken + HEADER_ROWS).max(1);
        if table.is_empty() || scene_size(cols, left).is_none() {
            return Vec::new();
        }
        let heading = [Span::gap(GUTTER), Span::new("Plans", TEXT)];
        std::iter::once(self.line(&heading, cols))
            .chain(
                table
                    .iter()
                    .map(|row| format!(" {}", clip_ansi(row, cols.saturating_sub(GUTTER)))),
            )
            .collect()
    }

    /// The pane's body: the tracks of the friends over the garden, or just the garden, or a word when it is too
    /// small for any of that.
    fn body(
        &mut self,
        pane: &Pane,
        mates: &[&Mate],
        height: usize,
        wake: &mut Wake,
    ) -> Vec<String> {
        let cols = pane.cols;
        if mates.is_empty() {
            return match scene_size(cols, height) {
                Some(size) => {
                    let scene = self.garden(pane, size, &[], &[], "dormant", wake);
                    grounded(scene, height)
                }
                None => self.alone("dormant", cols, height, DIM),
            };
        }
        let colors: Vec<usize> = mates.iter().map(|m| m.color).collect();
        let plan = crew::plan(cols, height, &colors);
        let Some(size) = plan.main else {
            return self.alone(&format!("+{}", mates.len()), cols, height, DIM);
        };
        let shown = &mates[..plan.slots.len()];
        let more = if plan.more > 0 {
            format!("+{}", plan.more)
        } else {
            String::new()
        };
        let legend = legend_of(plan.legend, plan.per_row, cols, shown, pane.ms, self.still);
        let mut out: Vec<String> = legend.iter().map(|line| self.line(line, cols)).collect();
        let scene = self.garden(pane, size, shown, &plan.slots, &more, wake);
        out.extend(grounded(scene, height.saturating_sub(plan.legend)));
        out
    }

    /// `text` alone in the middle of the body, for a pane too small for any garden.
    fn alone(&self, text: &str, cols: usize, height: usize, ink: usize) -> Vec<String> {
        let shown = fit(text, cols.saturating_sub(2 * GUTTER));
        let mut out = vec![String::new(); height.saturating_sub(1) / 2];
        let pad = Span::gap(cols.saturating_sub(cells(&shown)) / 2);
        out.push(self.line(&[pad, Span::new(shown, ink)], cols));
        out
    }

    /// The garden scene centered on a ground that runs the width of the pane, the friends standing
    /// on it in front of the fern and behind the big gardener, and a caption in the soil.
    fn garden(
        &mut self,
        pane: &Pane,
        size: usize,
        mates: &[&Mate],
        slots: &[Station],
        caption: &str,
        wake: &mut Wake,
    ) -> Vec<String> {
        let Pane { id, run, cols, ms } = *pane;
        let wide = scene::SIZES[size].0;
        let left = cols.saturating_sub(wide) / 2;
        let art = self.scene.show(id, run, size, self.still, wake.now);
        let mut grid: Vec<Vec<(usize, char)>> = art
            .iter()
            .map(|row| {
                let mut cells = vec![(DIM, ' '); cols];
                let mut x = left;
                for (ink, text) in row {
                    for c in text.chars() {
                        if let Some(cell) = cells.get_mut(x) {
                            *cell = (*ink, c);
                        }
                        x += 1;
                    }
                }
                cells
            })
            .collect();
        if let Some(due) = self.scene.due {
            wake.by(due);
        }
        let rows = grid.len();
        if rows < 4 {
            return grid
                .iter()
                .map(|row| paint_cells(row, &self.palette))
                .collect();
        }
        // The mound's ground line goes on past the scene, so friends stand on it wherever they walk.
        for x in (0..left).chain(left + wide..cols) {
            grid[rows - 2][x] = (MOSS, GROUND);
        }
        if !slots.is_empty() {
            let fill = run.fill;
            let need = Need {
                wilting: fill.is_some_and(|f| f > 755),
                young: fill.is_none_or(|f| f < 333),
                pruning: self.scene.cutting(),
            };
            let poses = crew::poses_of(slots, mates, ms, self.still, need, cols);
            let mut yard = Yard::new(cols);
            for (pose, mate) in poses.iter().zip(mates) {
                if let Some(pose) = pose {
                    yard.stamp(pose, mate.color);
                }
            }
            stand_on(&mut grid, &yard);
            if !self.still {
                wake.within(CREW_MS - ms.rem_euclid(CREW_MS));
            }
        }
        if !caption.is_empty() {
            centered(&mut grid[rows - 1], &fit(caption, cols.saturating_sub(2)));
        }
        grid.iter()
            .map(|row| paint_cells(row, &self.palette))
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::garden::{
        CREW,
        testing::{T0, board, fill, finish, milestone, start},
    };
    use serde_json::json;
    use std::collections::BTreeSet;

    const SECOND: i64 = 1000;
    const SIZES: [(usize, usize); 22] = [
        (1, 1),
        (3, 2),
        (8, 3),
        (15, 20),
        (16, 7),
        (16, 12),
        (17, 30),
        (20, 9),
        (24, 5),
        (24, 24),
        (26, 14),
        (30, 40),
        (33, 3),
        (40, 8),
        (44, 24),
        (44, 40),
        (60, 30),
        (72, 18),
        (100, 36),
        (120, 60),
        (200, 12),
        (9, 80),
    ];

    /// A row of the screen with its color escapes taken out.
    fn strip(text: &str) -> String {
        let mut out = String::new();
        let mut chars = text.chars().peekable();
        while let Some(c) = chars.next() {
            if c == '\x1b' && chars.peek() == Some(&'[') {
                chars.next();
                for n in chars.by_ref() {
                    if ('@'..='~').contains(&n) {
                        break;
                    }
                }
            } else {
                out.push(c);
            }
        }
        out
    }
    fn plain(screen: &[String]) -> Vec<String> {
        screen.iter().map(|row| strip(row)).collect()
    }
    /// Whether a row has nothing in it that moves the cursor or changes the screen: its only escapes are colors.
    fn only_colors(row: &str) -> bool {
        let mut chars = row.chars().peekable();
        while let Some(c) = chars.next() {
            if c == '\x1b' {
                if chars.next() != Some('[') {
                    return false;
                }
                let mut closed = false;
                for n in chars.by_ref() {
                    if n == 'm' {
                        closed = true;
                        break;
                    }
                    if !(n.is_ascii_digit() || n == ';') {
                        return false;
                    }
                }
                if !closed {
                    return false;
                }
            } else if c.is_control() {
                return false;
            }
        }
        true
    }
    fn view(still: bool) -> Full {
        Full::new(still, true)
    }
    fn draw(full: &mut Full, b: &Board, cols: usize, rows: usize, ms: i64) -> Vec<String> {
        full.render(b, None, cols, rows, "", ms).0
    }
    /// Which of the crew's colors a screen draws in.
    fn crew_colors(screen: &[String]) -> BTreeSet<usize> {
        let palette = palette(true);
        (0..8)
            .filter(|i| screen.iter().any(|row| row.contains(&palette[CREW + i])))
            .collect()
    }
    fn with_usage(full: &mut Full, ms: i64) {
        let reset = |after: i64| {
            chrono::DateTime::from_timestamp_millis(ms + after)
                .unwrap()
                .to_rfc3339()
        };
        full.learn(&json!({"usage":{"version":1,"rows":[
            {"plan":"Claude Max","window":"5h","used":42,"resets_at":reset(3 * 3_600_000 + 35 * 60_000)},
            {"plan":"Claude Max","window":"week","used":93,"resets_at":null},
            {"plan":"ChatGPT Plus","window":"5h","used":61,"resets_at":reset(20 * 60_000)},
            {"plan":"Antigravity Pro","window":"5h","used":12,"resets_at":null},
        ]}}));
    }

    #[test]
    fn the_header_names_the_driver_and_counts_every_life_stage() {
        let mut b = board(4);
        finish(&mut b, "a1", true, T0 + 5 * SECOND);
        finish(&mut b, "a2", false, T0 + 6 * SECOND);
        let ms = T0 + 10 * SECOND;
        let mut full = view(false);
        let screen = draw(&mut full, &b, 80, 30, ms);
        let rows = plain(&screen);
        let counts = "2 unfurling · 1 frond · 1 wilted";
        assert!(
            rows[0].starts_with(" ⢞⡳ fern  ⡜⢣ claude-opus-5-5 · high  "),
            "{}",
            rows[0]
        );
        assert!(rows[0].ends_with(counts), "{}", rows[0]);
        // A cell of gutter at each side, the counts against the right one.
        assert_eq!(cells(&rows[0]), 79);
        assert_eq!(rows[1], format!(" {}", "─".repeat(78)));
        // The words wear the colors of their life stage: secondary, sprout and the ember of a failure.
        let pal = palette(true);
        for (word, slot) in [
            ("2 unfurling", SECONDARY),
            ("1 frond", SPROUT),
            ("1 wilted", EMBER),
        ] {
            let at = screen[0].find(word).unwrap();
            assert!(screen[0][..at].ends_with(&pal[slot]), "{word}");
        }
        assert!(screen[0].contains(&pal[FROND]) && screen[1].contains(&pal[LINE]));
        // The driver's badge gives way before the counts do, and the counts stay once there is room for them.
        for cols in 16..=140 {
            let row = plain(&draw(&mut full, &b, cols, 30, ms))[0].clone();
            assert!(cells(&row) <= cols, "{cols}: {row}");
            if cols >= 34 {
                assert!(row.ends_with(counts), "{cols}: {row}");
                assert!(cells(&row) < cols, "{cols}: {row}");
            }
            if cols >= 42 {
                assert!(row.starts_with(" ⢞⡳ fern"), "{cols}: {row}");
            }
            if cols >= 69 {
                assert!(row.contains("⡜⢣ claude-opus-5-5 · high"), "{cols}: {row}");
            }
        }
        // The context window's fill follows the badge when there is room to spare, whole and then bare.
        fill(&mut b, 420, T0);
        let row = |full: &mut Full, cols| plain(&draw(full, &b, cols, 30, ms))[0].clone();
        let wide = row(&mut full, 100);
        assert!(
            wide.contains("⡜⢣ claude-opus-5-5 · high · 42% context  "),
            "{wide}"
        );
        let screen = draw(&mut full, &b, 100, 30, ms);
        let at = screen[0].find("42%").unwrap();
        assert!(screen[0][..at].ends_with(&pal[SECONDARY]));
        let bare = row(&mut full, 80);
        assert!(
            bare.contains("· high · 42%  ") && !bare.contains("context"),
            "{bare}"
        );
        assert!(!row(&mut full, 70).contains("42%"));
        for cols in 16..=140 {
            let row = row(&mut full, cols);
            assert!(cells(&row) <= cols, "{cols}: {row}");
            assert!(row.ends_with(counts) || cols < 34, "{cols}: {row}");
        }
        // Nobody on the board is a dormant garden, and a run with no driver named has no badge.
        let alone = board(0);
        assert!(plain(&draw(&mut full, &alone, 60, 30, ms))[0].ends_with("dormant"));
        let mut nameless = Board::default();
        nameless.apply_at(
            &json!({"run":{"run_id":"r","harness":"codex","started_ms":T0}}),
            T0,
        );
        let row = plain(&draw(&mut full, &nameless, 60, 30, ms))[0].clone();
        assert!(
            row.starts_with(" ⢞⡳ fern ") && row.ends_with("dormant") && !row.contains('⡜'),
            "{row}"
        );
    }

    #[test]
    fn the_pane_is_exactly_the_terminal_and_every_row_fits_at_every_size() {
        for (cols, rows) in SIZES {
            for n in [0, 1, 3, 8, 12] {
                for still in [false, true] {
                    for usage in [false, true] {
                        let mut b = board(n);
                        for i in 0..n.min(5) {
                            milestone(
                                &mut b,
                                &format!("a{i}"),
                                i as u64 % 4,
                                4,
                                "Write the tests",
                                T0 + SECOND,
                            );
                        }
                        let mut full = view(still);
                        if usage {
                            with_usage(&mut full, T0);
                        }
                        let (screen, wake) =
                            full.render(&b, None, cols, rows, "", T0 + 20 * SECOND);
                        let tag = format!("{cols}x{rows} n={n} still={still} usage={usage}");
                        assert_eq!(screen.len(), rows, "{tag}");
                        for (i, row) in screen.iter().enumerate() {
                            assert!(only_colors(row), "{tag} row {i}: {row:?}");
                            assert!(cells(&strip(row)) <= cols, "{tag} row {i}: {}", strip(row));
                        }
                        // The header is never cut by what comes under it, and the footer is the last line.
                        if cols >= 40 {
                            assert!(strip(&screen[0]).contains("⢞⡳ fern"), "{tag}");
                        }
                        if rows >= 2 && cols >= 16 {
                            let foot = strip(&screen[rows - 1]);
                            let said = " claude-code has not reported a context window for claude-opus-5-5 yet, so the fern stays a shrub";
                            assert_eq!(foot, fit(said, cols), "{tag}");
                        }
                        // With the scene on screen and motion allowed something is always due.
                        if !still && rows >= 10 && cols >= 16 && n == 0 {
                            assert!(wake.is_some(), "{tag}");
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn a_friend_is_drawn_for_each_agent_each_in_its_own_color_and_twelve_are_eight_and_a_plus_four()
    {
        for n in [0, 1, 3, 8, 12] {
            let b = board(n);
            let mut full = view(false);
            let screen = draw(&mut full, &b, 44, 40, T0 + 60 * SECOND);
            let rows = plain(&screen);
            assert_eq!(crew_colors(&screen).len(), n.min(8), "{n}");
            if n > 0 {
                assert!(rows[0].contains(&format!("{n} unfurling")), "{}", rows[0]);
            }
            let count = rows.iter().filter(|r| r.contains('+')).count();
            if n > 8 {
                assert_eq!(
                    rows.iter()
                        .filter(|r| r.contains(&format!(" +{} ", n - 8)))
                        .count(),
                    1,
                    "{rows:#?}"
                );
            } else {
                assert_eq!(count, 0, "{n}: {rows:#?}");
            }
        }
        // Each friend's track and badge are in its color, and its friend in the garden is too.
        let b = board(3);
        let mut full = view(true);
        let screen = draw(&mut full, &b, 60, 30, T0 + 60 * SECOND);
        let pal = palette(true);
        for i in 0..3 {
            let at = screen
                .iter()
                .position(|r| r.contains(&pal[CREW + i]))
                .unwrap();
            assert!(
                (2..8).contains(&at),
                "friend {i} first in a track at row {at}"
            );
            let last = screen
                .iter()
                .rposition(|r| r.contains(&pal[CREW + i]))
                .unwrap();
            assert!(last >= 20, "friend {i} also in the garden, at row {last}");
        }
    }

    #[test]
    fn a_friends_badge_and_track_read_as_they_did_in_the_original_pane() {
        let mut b = Board::default();
        b.apply_at(
            &json!({"run":{"run_id":"r","harness":"codex","started_ms":T0}}),
            T0,
        );
        b.apply_at(&json!({"agent":{"run_id":"r","agent_id":"w0","title":"CLI picker and fern pref","role":"implementer","family":"openai","model":"gpt-6.3-astra","effort":"xhigh","first_ms":T0}}), T0);
        start(&mut b, "w0", T0);
        milestone(&mut b, "w0", 1, 5, "Plan", T0);
        milestone(&mut b, "w0", 2, 5, "Write CLI tests", T0 + 1);
        let mut full = view(true);
        let wide = plain(&draw(&mut full, &b, 60, 30, T0 + 60 * SECOND));
        assert!(
            wide[2].contains("⢎⡱ CLI picker and fern pref · gpt-6.3-astra · xhigh"),
            "{}",
            wide[2]
        );
        assert!(wide[3].contains("2/5 ⠶⠶⠒⠒⠒ Write CLI tests"), "{}", wide[3]);
        let narrow = plain(&draw(&mut full, &b, 24, 30, T0 + 60 * SECOND));
        assert!(narrow[2].contains("CLI picker and…"), "{}", narrow[2]);
        assert!(narrow[3].contains("2/5 ⠶⠶⠒⠒⠒ Write CL…"), "{}", narrow[3]);
        // A worker with full access wears the warning in ember, and it is never the part that is cut.
        b.apply_at(
            &json!({"agent":{"run_id":"r","agent_id":"w0","access":"full"}}),
            T0,
        );
        let screen = draw(&mut full, &b, 24, 30, T0 + 60 * SECOND);
        assert!(
            strip(&screen[2]).trim_end().ends_with("! full"),
            "{}",
            strip(&screen[2])
        );
        let at = screen[2].find("! full").unwrap();
        assert!(screen[2][..at].ends_with(&palette(true)[EMBER]));
    }

    #[test]
    fn the_idle_garden_stands_on_a_long_ground_with_its_word_in_the_soil() {
        let mut full = view(true);
        let b = board(0);
        for (cols, rows) in [(100, 36), (60, 20), (26, 14), (16, 12)] {
            let screen = draw(&mut full, &b, cols, rows, T0 + 5 * SECOND);
            let text = plain(&screen);
            assert_eq!(crew_colors(&screen).len(), 0);
            // The word is in the soil, the bottom row of the scene, over the footer.
            assert!(
                text[rows - 2].contains(" dormant "),
                "{cols}x{rows}: {:?}",
                text[rows - 2]
            );
            // The mound's ground line is one line from side to side, in moss, where the scene leaves room or not.
            let ground = &text[rows - 3];
            assert_eq!(ground.chars().count(), cols, "{cols}x{rows}: {ground:?}");
            assert!(screen[rows - 3].starts_with(&palette(true)[MOSS]));
            if cols > 26 {
                assert!(
                    ground.starts_with("⠉⠉⠉⠉") && ground.ends_with("⠉⠉⠉⠉"),
                    "{ground:?}"
                );
            }
        }
        // The garden rests on the bottom of the body, and the sky above it is clear.
        let text = plain(&draw(&mut full, &b, 60, 30, T0));
        assert_eq!(scene::SIZES[scene_size(60, 27).unwrap()], (58, 26));
        assert!(text[2].trim().is_empty(), "{text:#?}");
        assert!(text[3..28].iter().any(|r| !r.trim().is_empty()));
        // Too small for a garden the word stands alone, in the middle of the body.
        let text = plain(&draw(&mut full, &b, 15, 20, T0));
        assert_eq!(
            text.iter().skip(2).position(|r| r.contains("dormant")),
            Some(8)
        );
        assert!(
            text[10].starts_with("    ") && text[10].trim() == "dormant",
            "{:?}",
            text[10]
        );
        let text = plain(&draw(&mut full, &b, 40, 8, T0));
        assert_eq!(
            text.iter()
                .skip(2)
                .filter(|r| r.contains("dormant"))
                .count(),
            1
        );
        assert!(!text.iter().any(|r| r.contains('⠉')));
    }

    #[test]
    fn the_big_gardener_stays_in_front_of_a_friend_and_a_friend_in_front_of_the_plants() {
        let mut grid = vec![vec![(DIM, ' '); 8]; 8];
        grid[5][1] = (FROND, '⣿');
        grid[5][2] = (MOSS, '⣿');
        grid[4][1] = (FROND, '⣿');
        grid[4][2] = (FROND, ' ');
        let before = grid.clone();
        let mut yard = Yard::new(8);
        // Two cells wide, two dots up, so it stands in the two rows over the mound line.
        let friend = crew::Pose {
            hop: 2,
            ..crew::Pose::standing(2, 1)
        };
        yard.stamp(&friend, 3);
        stand_on(&mut grid, &yard);
        // The gardener's cells are as they were, wherever the friend would have been.
        assert_eq!(grid[5][1], before[5][1]);
        assert_eq!(grid[4][1], before[4][1]);
        // A friend takes the plants' cells and a blank one even if it was green, in its own color.
        assert_eq!(grid[5][2].0, CREW + 3);
        assert_ne!(grid[5][2].1, '⣿');
        assert_eq!(grid[4][2].0, CREW + 3);
        assert_eq!(grid[5][3], before[5][3]);
        // Only the two rows over the mound line are touched, and every other row is as it was.
        for row in [0, 1, 2, 3, 6, 7] {
            assert_eq!(grid[row], before[row], "row {row}");
        }
        // A scene with no room for its friends is left as it is.
        let mut short = vec![vec![(DIM, 'x'); 8]; 3];
        stand_on(&mut short, &yard);
        assert!(short.iter().flatten().all(|c| *c == (DIM, 'x')));
    }

    #[test]
    fn a_milestone_reached_sparkles_and_the_friend_hops_for_a_moment_and_then_it_settles() {
        let mut b = board(1);
        milestone(&mut b, "a0", 1, 3, "Read the code", T0 + 20 * SECOND);
        let grew = T0 + 90 * SECOND;
        milestone(&mut b, "a0", 2, 3, "Make the change", grew);
        let pal = palette(true);
        let mut full = view(false);
        let spark = |screen: &[String]| {
            // The same braille dots can occur in the plant below the legend.
            let progress = &screen[3];
            (progress.contains('⡪') || progress.contains('⢕')) && progress.contains(&pal[SPROUT])
        };
        // The row over the friends' own, where a hop lifts a friend, in the friend's own color.
        let lifted = |screen: &[String]| screen[screen.len() - 1 - 4].contains(&pal[CREW]);
        let during = draw(&mut full, &b, 60, 30, grew + CREW_MS);
        assert!(spark(&during));
        assert!(plain(&during)[3].contains("2/3 ⠶"), "{}", plain(&during)[3]);
        let hops = (0..10)
            .filter(|k| lifted(&draw(&mut full, &b, 60, 30, grew + k * CREW_MS)))
            .count();
        assert!((3..10).contains(&hops), "{hops}");
        let after = draw(&mut full, &b, 60, 30, grew + 10 * SECOND);
        assert!(!spark(&after));
        assert!(
            plain(&after)[3].contains("2/3 ⠶⠶⠒ Make the change"),
            "{}",
            plain(&after)[3]
        );
        // Under reduced motion it never sparkles or hops.
        let mut still = view(true);
        assert!(!spark(&draw(&mut still, &b, 60, 30, grew + CREW_MS)));
    }

    #[test]
    fn a_finished_friend_waves_then_walks_off_and_a_wilted_one_says_so_in_ember() {
        let mut b = board(2);
        let end = T0 + 60 * SECOND;
        finish(&mut b, "a0", true, end);
        finish(&mut b, "a1", false, end + SECOND);
        let pal = palette(true);
        let mut full = view(false);
        let at = |full: &mut Full, ms: i64| draw(full, &b, 60, 30, end + ms);
        let screen = at(&mut full, 2 * SECOND);
        let rows = plain(&screen);
        assert!(rows[0].ends_with("1 frond · 1 wilted"), "{}", rows[0]);
        // The finished one's track is full and says frond, the wilted one's says wilted in ember.
        assert!(rows[3].contains("⠶⠶⠶⠶ frond"), "{}", rows[3]);
        let wilted = screen[5].find("wilted").unwrap();
        assert!(screen[5][..wilted].ends_with(&pal[EMBER]));
        assert!(rows[4].contains('✗') && rows[2].contains('✓'));
        // Both stay, with their tracks, until the one that finished last has walked off.
        let hold = crew::leave_ms(60);
        assert!(plain(&at(&mut full, hold - 100))[3].contains("frond"));
        let gone = plain(&at(&mut full, hold + SECOND + 100));
        assert!(
            !gone[2..]
                .iter()
                .any(|r| r.contains("frond") || r.contains("wilted")),
            "{gone:#?}"
        );
        assert!(
            gone[0].ends_with("1 frond · 1 wilted"),
            "the header still counts them: {}",
            gone[0]
        );
        // And for three minutes after they finished, not longer.
        let late = plain(&at(&mut full, 3 * 60 * SECOND + 2 * SECOND));
        assert!(late[0].ends_with("dormant"), "{}", late[0]);
        assert!(plain(&at(&mut full, 3 * 60 * SECOND - SECOND))[0].contains("1 frond"));
    }

    #[tokio::test(start_paused = true)]
    async fn the_scene_wakes_for_the_next_frame_and_otherwise_only_for_what_expires() {
        let mut b = board(2);
        fill(&mut b, 300, T0);
        // Moving, a friend steps every 250 ms, so the pane is due within a frame.
        let mut moving = view(false);
        let started = Instant::now();
        let (_, wake) = moving.render(&b, None, 60, 30, "", T0 + 100 * SECOND + 10);
        let due = wake.unwrap().duration_since(started);
        assert_eq!(due, Duration::from_millis(240));
        // Holding still, nothing is due while everyone works.
        let mut still = view(true);
        let (_, wake) = still.render(&b, None, 60, 30, "", T0 + 100 * SECOND);
        assert!(wake.is_none());
        // A friend finishing is due to leave, and the header to forget it after the linger.
        finish(&mut b, "a0", true, T0 + 100 * SECOND);
        let started = Instant::now();
        let (_, wake) = still.render(&b, None, 60, 30, "", T0 + 101 * SECOND);
        let due = wake.unwrap().duration_since(started);
        let hold = Duration::from_millis(crew::leave_ms(60) as u64);
        assert_eq!(due, hold - Duration::from_secs(1));
        let (_, wake) = still.render(
            &b,
            None,
            60,
            30,
            "",
            T0 + 100 * SECOND + crew::leave_ms(60) + SECOND,
        );
        let due = wake.unwrap().duration_since(Instant::now());
        assert!(
            due > Duration::from_secs(100) && due < Duration::from_secs(180),
            "{due:?}"
        );
        let (_, wake) = still.render(
            &b,
            None,
            60,
            30,
            "",
            T0 + 100 * SECOND + 3 * 60 * SECOND + SECOND,
        );
        assert!(wake.is_none());
    }

    #[test]
    fn reduced_motion_holds_one_frame_from_one_moment_to_the_next() {
        let mut b = board(8);
        for i in 0..8 {
            milestone(
                &mut b,
                &format!("a{i}"),
                i as u64 % 5,
                5,
                "Read the code",
                T0 + SECOND,
            );
        }
        let mut full = view(true);
        let first = draw(&mut full, &b, 44, 40, T0 + 10 * SECOND);
        for later in [3 * SECOND, 60 * SECOND, 5 * 60 * SECOND] {
            assert_eq!(draw(&mut full, &b, 44, 40, T0 + 10 * SECOND + later), first);
        }
        // In it every friend holds a chore at its station, and each badge opens on a dot.
        assert_eq!(crew_colors(&first).len(), 8);
        let rows = plain(&first);
        assert!(
            rows[2..10].iter().step_by(2).all(|r| r.contains('•')),
            "{rows:#?}"
        );
        // The same board with motion allowed does not hold still.
        let mut moving = view(false);
        let (a, b2) = (
            draw(&mut moving, &b, 44, 40, T0 + 10 * SECOND),
            draw(&mut moving, &b, 44, 40, T0 + 10 * SECOND + 750),
        );
        assert_ne!(a, b2);
        assert_eq!(
            plain(&a)[2..10].iter().filter(|r| r.contains('•')).count(),
            0
        );
    }

    #[test]
    fn the_plan_table_sits_under_the_garden_when_the_pane_has_room_for_both() {
        let mut b = board(2);
        fill(&mut b, 420, T0);
        let ms = T0 + 60 * SECOND;
        let mut full = view(true);
        let without = plain(&draw(&mut full, &b, 80, 40, ms));
        assert!(!without.iter().any(|r| r.contains("Plans")));
        with_usage(&mut full, ms);
        let rows = plain(&draw(&mut full, &b, 80, 40, ms));
        let heading = rows.iter().position(|r| r == " Plans").unwrap();
        assert_eq!(
            rows[heading + 1].split_whitespace().collect::<Vec<_>>(),
            ["Plan", "5h", "used", "Week", "used"]
        );
        let names: Vec<&str> = rows[heading + 2..heading + 5]
            .iter()
            .map(|r| r.split_whitespace().next().unwrap())
            .collect();
        assert_eq!(names, ["Claude", "GPT", "AGY"]);
        // The scene's soil and its ground are over it and the footer under it, and the table takes the pane's width.
        assert!(
            rows[heading - 2].starts_with("⠉⠉⠉") || rows[heading - 2].contains('⠉'),
            "{}",
            rows[heading - 2]
        );
        assert_eq!(heading + 5, rows.len() - 1);
        assert!(rows.last().unwrap().starts_with(" r · 42% full"));
        assert!(rows[heading + 2].contains("42%") && rows[heading + 2].contains("93%"));
        assert!(
            rows[heading + 2].contains("· 3h35m"),
            "{}",
            rows[heading + 2]
        );
        assert!(rows[heading + 3].contains("· 20m"), "{}", rows[heading + 3]);
        assert!(
            cells(rows[heading + 2].trim_end()) >= 70,
            "{}",
            rows[heading + 2]
        );
        assert!(
            rows[heading + 2].starts_with(" Claude"),
            "{}",
            rows[heading + 2]
        );
        // The pane gives its room to the garden first: the table is left out before the scene would not fit.
        let mut least = None;
        for height in 8..40 {
            let rows = plain(&draw(&mut full, &b, 80, height, ms));
            if rows.iter().any(|r| r == " Plans") {
                least.get_or_insert(height);
                assert!(rows.iter().any(|r| r.contains('⠉')), "{height}: no scene");
                assert!(
                    rows[0].contains("fern") && rows[height - 1].starts_with(" r · "),
                    "{height}"
                );
            } else {
                assert!(least.is_none(), "{height}: the table came and went");
            }
        }
        // The heading and its four rows, the header and its rule, a scene of seven rows and the footer.
        assert_eq!(least, Some(5 + 2 + 7 + 1));
        // A pane too narrow for a table has none rather than a cut one.
        for cols in 16..30 {
            let rows = plain(&draw(&mut full, &b, cols, 40, ms));
            assert!(rows.iter().all(|r| cells(r) <= cols));
        }
        assert!(
            !plain(&draw(&mut full, &b, 17, 40, ms))
                .iter()
                .any(|r| r.contains("Plan"))
        );
    }

    #[test]
    fn plan_usage_that_does_not_add_up_says_to_update_and_a_flood_is_not_taken_in() {
        let b = board(0);
        let mut full = view(true);
        full.learn(&json!({"usage":{"version":2,"rows":[]}}));
        let rows = plain(&draw(&mut full, &b, 60, 30, T0));
        let at = rows.iter().position(|r| r == " Plans").unwrap();
        assert_eq!(rows[at + 1].trim(), "update Fern");
        // Nothing that is not usage, or is too much of it, replaces what the pane has.
        full.learn(&json!({"run":{"run_id":"r"}}));
        full.learn(&json!({"usage":null}));
        full.learn(&json!({"usage":[1,2]}));
        let many: Vec<Value> = (0..300)
            .map(|_| json!({"plan":"Claude","window":"5h","used":1,"resets_at":null}))
            .collect();
        full.learn(&json!({"usage":{"version":1,"rows":many}}));
        let heavy = "x".repeat(200_000);
        full.learn(
            &json!({"usage":{"version":1,"rows":[{"plan":heavy,"window":"5h","used":1,"resets_at":null}]}}),
        );
        assert_eq!(
            plain(&draw(&mut full, &b, 60, 30, T0))[at + 1].trim(),
            "update Fern"
        );
        with_usage(&mut full, T0);
        assert!(
            plain(&draw(&mut full, &b, 60, 30, T0))
                .iter()
                .any(|r| r.contains("42%"))
        );
        assert!(full.plans() && !crate::garden::View::new(true, true).plans());
    }

    #[test]
    fn the_footer_says_what_the_run_does_not_send() {
        let mut full = view(true);
        let foot = |full: &mut Full, b: &Board, note: &str| {
            let (screen, _) = full.render(b, None, 100, 20, note, T0);
            strip(&screen[19]).trim_end().to_string()
        };
        assert_eq!(
            foot(&mut full, &Board::default(), ""),
            " waiting for a session · start one with fern"
        );
        let mut b = Board::default();
        b.apply_at(
            &json!({"run":{"run_id":"r1","harness":"codex","started_ms":T0}}),
            T0,
        );
        assert_eq!(foot(&mut full, &b, ""), " r1 · waiting for its driver");
        b.apply_at(&json!({"agent":{"run_id":"r1","agent_id":"main","family":"openai","model":"gpt-6.3-astra"}}), T0);
        assert_eq!(
            foot(&mut full, &b, ""),
            " codex has not reported a context window for gpt-6.3-astra yet, so the fern stays a shrub"
        );
        b.apply_at(&json!({"event":{"run_id":"r1","agent_id":"main","kind":"usage","harness":"codex","ts_ms":T0,"recv_ms":T0,"fill_pm":123}}), T0);
        assert_eq!(foot(&mut full, &b, ""), " r1 · 12% full");
        // A note of the daemon's, or of a replay, is what the line says instead, and it is made safe.
        assert_eq!(
            foot(&mut full, &b, "started a new daemon"),
            " started a new daemon"
        );
        assert_eq!(
            foot(&mut full, &b, "bad\u{1b}[2J\u{7}news"),
            " bad [2J news"
        );
        assert_eq!(full.replaying("run.jsonl"), "replaying run.jsonl");
        assert_eq!(full.replayed("run.jsonl"), "replayed run.jsonl · q to quit");
        // Asked about a run that is not there, it waits for one, whatever else is on the board.
        let (screen, _) = full.render(&b, Some("other"), 100, 20, "", T0);
        assert!(strip(&screen[19]).contains("waiting for a session"));
        // And a line too long for the pane ends in an ellipsis rather than wrapping.
        let (screen, _) = full.render(&b, None, 20, 20, "a note that is much too long to fit", T0);
        assert_eq!(strip(&screen[19]), " a note that is muc…");
    }

    #[test]
    fn a_painted_row_is_never_wider_than_the_pane_and_a_cut_ends_it() {
        let ink = palette(true);
        for cols in 0..12 {
            for text in [
                "❤\u{fe0f}❤\u{fe0f}❤\u{fe0f}",
                "日本語",
                "e\u{301}e\u{301}e\u{301}",
                "🚀🚀🚀",
                "abcdef",
            ] {
                let row = paint(
                    &[Span::new(text, FROND), Span::new("tail", DIM)],
                    &ink,
                    cols,
                );
                assert!(cells(&strip(&row)) <= cols, "{cols}: {text}");
                assert!(only_colors(&row), "{cols}: {row:?}");
            }
        }
        let cut = paint(
            &[Span::new("abcdef", FROND), Span::new("tail", DIM)],
            &ink,
            4,
        );
        assert_eq!(strip(&cut), "abcd");
        // Blanks take no color, and a color is only set again where it changes.
        let spans = [
            Span::new("a", FROND),
            Span::gap(1),
            Span::new("b", FROND),
            Span::new("c", DIM),
        ];
        let row = paint(&spans, &ink, 10);
        assert_eq!(row.matches(&ink[FROND]).count(), 1);
        assert_eq!(strip(&row), "a bc");
        // Scene cells the same, and a row of blanks is nothing at all.
        let cells = [
            (MOSS, '⠉'),
            (MOSS, '⠉'),
            (DIM, ' '),
            (SPROUT, '⠂'),
            (DIM, ' '),
        ];
        let row = paint_cells(&cells, &ink);
        assert_eq!(row.matches(&ink[MOSS]).count(), 1);
        assert_eq!(strip(&row), "⠉⠉ ⠂");
        assert_eq!(paint_cells(&[(DIM, ' '); 4], &ink), "");
        // Escapes in a plan row are kept only when they are colors.
        let rows = clip_ansi("\u{1b}[38;2;1;2;3mab\u{1b}[2Jcd\u{1b}]0;x\u{7}\u{1b}[0m", 3);
        assert_eq!(rows, "\u{1b}[38;2;1;2;3mabc");
        assert!(only_colors(&clip_ansi(
            "\u{1b}[0;1mwide 日本語\u{1b}[0m",
            8
        )));
    }

    #[test]
    fn hostile_text_never_reaches_the_screen_and_wide_text_never_overflows_it() {
        let hostile = [
            "\u{1b}[2J\u{1b}[H",
            "\u{1b}]0;pwned\u{7}",
            "evil\u{9b}31m\r\ntitle",
            "bidi \u{202e}reversed\u{2066}",
            "日本語のタスクを実行する",
            "🚀🚀🚀 launch",
            "e\u{301}e\u{301}e\u{301}e\u{301}e\u{301}",
            "אבגד הוז חטי",
            "❤\u{fe0f}❤\u{fe0f}❤\u{fe0f}",
            "tab\tand\0nul",
        ];
        let mut b = Board::default();
        b.apply_at(
            &json!({"run":{"run_id":"r\u{1b}[31m","harness":"x\u{1b}c","started_ms":T0}}),
            T0,
        );
        b.apply_at(&json!({"agent":{"run_id":"r\u{1b}[31m","agent_id":"main","family":"anthropic","model":"m\u{1b}[2Jodel","effort":"hi\u{1b}gh"}}), T0);
        b.apply_at(&json!({"event":{"run_id":"r\u{1b}[31m","agent_id":"main","kind":"usage","harness":"x","ts_ms":T0,"recv_ms":T0,"fill_pm":420}}), T0);
        for (i, text) in hostile.iter().enumerate() {
            let id = format!("w\u{1b}{i}");
            b.apply_at(&json!({"agent":{"run_id":"r\u{1b}[31m","agent_id":id,"title":text,"role":text,"model":text,"effort":text,"family":"openai","access":"full"}}), T0);
            b.apply_at(&json!({"event":{"run_id":"r\u{1b}[31m","agent_id":id,"kind":"agent_start","ts_ms":T0,"recv_ms":T0}}), T0);
            b.apply_at(&json!({"milestone":{"run_id":"r\u{1b}[31m","agent_id":id,"done":1,"total":3,"label":text}}), T0);
        }
        for (cols, rows) in SIZES {
            for still in [false, true] {
                let mut full = view(still);
                with_usage(&mut full, T0);
                let (screen, _) =
                    full.render(&b, None, cols, rows, "note\u{1b}[2J", T0 + 5 * SECOND);
                for (i, row) in screen.iter().enumerate() {
                    assert!(only_colors(row), "{cols}x{rows} row {i}: {row:?}");
                    assert!(
                        cells(&strip(row)) <= cols,
                        "{cols}x{rows} row {i}: {}",
                        strip(row)
                    );
                }
            }
        }
        // What is left of a title once it is made safe is still there to read.
        let mut full = view(true);
        let rows = plain(&draw(&mut full, &b, 120, 60, T0 + 5 * SECOND)).join("\n");
        assert!(
            rows.contains("[2J [H")
                && rows.contains("日本語のタスクを実行する")
                && rows.contains("🚀🚀🚀 launch")
        );
        assert!(rows.contains("bidi reversed") && !rows.contains('\u{202e}'));
    }

    #[test]
    fn resizing_redraws_the_scene_for_the_new_size_as_a_fresh_pane_would() {
        let mut b = board(3);
        milestone(&mut b, "a1", 2, 4, "Read the code", T0 + SECOND);
        fill(&mut b, 810, T0 + 2 * SECOND);
        let mut full = view(true);
        let ms = T0 + 30 * SECOND;
        for (cols, rows) in SIZES.iter().cycle().take(60) {
            let screen = draw(&mut full, &b, *cols, *rows, ms);
            assert_eq!(screen.len(), *rows);
            // Whatever the pane went through to get here, it draws what a fresh one would.
            assert_eq!(
                screen,
                draw(&mut view(true), &b, *cols, *rows, ms),
                "{cols}x{rows}"
            );
        }
        // The fill picks the scene's fern, and it holds as long as the fill does.
        let low = draw(&mut view(true), &board(0), 60, 30, ms);
        let mut dry = board(0);
        fill(&mut dry, 990, T0 + SECOND);
        let high = draw(&mut view(true), &dry, 60, 30, ms);
        assert_ne!(plain(&low)[26..28], plain(&high)[26..28]);
    }

    #[test]
    fn everything_it_keeps_is_bounded_by_what_the_board_holds() {
        let mut full = view(false);
        let mut b = Board::default();
        for run in 0..30 {
            let id = format!("run{run}");
            b.apply_at(
                &json!({"run":{"run_id":id,"harness":"codex","started_ms":T0 + run}}),
                T0,
            );
            for i in 0..12 {
                let agent = format!("w{i}");
                b.apply_at(
                    &json!({"agent":{"run_id":id,"agent_id":agent,"title":"t","family":"openai"}}),
                    T0,
                );
                b.apply_at(&json!({"event":{"run_id":id,"agent_id":agent,"kind":"agent_start","ts_ms":T0 + run,"recv_ms":T0 + run}}), T0);
            }
            let (_, _) = full.render(&b, Some(&id), 60, 30, "", T0 + 10 * SECOND);
            assert!(full.colors.len() <= crew::CREW_MAX * b.runs.len());
        }
        // Colors are only kept for friends of runs still on the board.
        b.runs.retain(|id, _| id == "run7");
        let (_, _) = full.render(&b, Some("run7"), 60, 30, "", T0 + 10 * SECOND);
        assert_eq!(full.colors.len(), crew::CREW_MAX);
        assert!(full.colors.keys().all(|(run, _)| run == "run7"));
        // A friend that is gone gives its color up to the next one.
        let before = full.colors.clone();
        let first = ("run7".to_owned(), "w0".to_owned());
        let freed = before[&first];
        b.runs.get_mut("run7").unwrap().crew.remove("w0");
        let (_, _) = full.render(&b, Some("run7"), 60, 30, "", T0 + 10 * SECOND);
        assert_eq!(full.colors.len(), crew::CREW_MAX);
        assert!(!full.colors.contains_key(&first));
        for (key, &color) in &full.colors {
            assert_eq!(color, before.get(key).copied().unwrap_or(freed));
        }
        // Nothing the wire holds makes the pane grow: a run of any size is eight friends and a count.
        let mut huge = board(0);
        for i in 0..2_000 {
            let id = format!("w{i}");
            huge.apply_at(
                &json!({"agent":{"run_id":"r","agent_id":id,"family":"openai"}}),
                T0,
            );
            start(&mut huge, &id, T0 + i);
        }
        let screen = draw(&mut view(true), &huge, 100, 40, T0 + 50 * SECOND);
        assert_eq!(screen.len(), 40);
        assert!(plain(&screen)[0].contains("unfurling"));
        assert_eq!(crew_colors(&screen).len(), 8);
    }
}
