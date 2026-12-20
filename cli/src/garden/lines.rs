//! Cell-aware text and color shared by the live Garden and the README artwork.
use super::fit;
use unicode_segmentation::UnicodeSegmentation;
use unicode_width::{UnicodeWidthChar, UnicodeWidthStr};

/// Text in one palette slot. `None` is blank space and takes no color.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Span {
    pub text: String,
    pub ink: Option<usize>,
}
impl Span {
    pub(super) fn new(text: impl Into<String>, ink: usize) -> Self {
        Self {
            text: text.into(),
            ink: Some(ink),
        }
    }
    pub(super) fn gap(cells: usize) -> Self {
        Self {
            text: " ".repeat(cells),
            ink: None,
        }
    }
}

pub(super) fn cells(text: &str) -> usize {
    text.width()
}
pub(super) fn width(runs: &[Span]) -> usize {
    runs.iter().map(|run| cells(&run.text)).sum()
}

/// Characters that draw nothing, or draw backwards: soft hyphens, zero width and bidi marks, and the tag block.
fn is_invisible(c: char) -> bool {
    matches!(c,
        '\u{ad}' | '\u{61c}' | '\u{180e}' | '\u{200b}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}'
        | '\u{2060}'..='\u{206f}' | '\u{feff}' | '\u{e0000}'..='\u{e007f}')
}

/// Wire text made safe to draw: controls become spaces, invisible marks go, and runs of whitespace collapse.
pub(super) fn clean(text: &str) -> String {
    text.chars()
        .filter(|c| !is_invisible(*c))
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

/// The text of `text` that fits `room` cells, and whether any was left out for want of room.
pub(super) fn cut(text: &str, room: usize) -> (String, bool) {
    if !text.chars().any(char::is_control) && cells(text) <= room {
        return (text.to_owned(), false);
    }
    let mut out = String::new();
    let mut used = 0;
    for cluster in text
        .graphemes(true)
        .filter(|s| !s.chars().any(char::is_control))
    {
        used += cells(cluster);
        if used > room {
            return (out, true);
        }
        out.push_str(cluster);
    }
    (out, false)
}

/// A line of spans as one row of ANSI, cut at `cols`. Each span is its own color, and blanks need none.
pub(super) fn paint(spans: &[Span], ink: &[String], cols: usize) -> String {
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
pub(super) fn paint_cells(row: &[(usize, char)], ink: &[String]) -> String {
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
pub(super) fn clip_ansi(text: &str, room: usize) -> String {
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
pub(super) fn spread(left: &[Span], right: &[Span], room: usize) -> Vec<Span> {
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
