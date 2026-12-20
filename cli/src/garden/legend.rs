//! Text for the full pane: colored runs, model badges and the two-row track each friend wears over the garden.
//! Everything here is a pure function of a friend, a width and the clock, so a test can draw any moment.
use super::{
    CREW, DIM, EMBER, Family, MOSS, SPROUT,
    crew::{CREW_MS, Mate, State},
    fit,
};
use unicode_width::UnicodeWidthStr;

pub(super) const SEPARATOR: &str = " · ";
pub(super) const FULL_MARK: &str = "! full";
const NO_MODEL: &str = "model not reported";
/// A friend's two-row track takes at least this many cells.
pub(super) const ENTRY_MIN: usize = 16;
/// A milestone's name shows while it keeps this many cells beside the segments.
const LABEL_MIN: usize = 6;
/// With no milestones the bar is this wide, with a brighter dot drifting along it a cell a second.
const SHIMMER_CELLS: usize = 4;
const SHIMMER_MS: i64 = 1000;
/// A milestone just reached sparkles, and its friend cheers, for this long.
pub(super) const CHEER_MS: i64 = 2500;
const SPINNER: [&str; 14] = [
    "⠈", "⠘", "⠸", "⢸", "⣸", "⣼", "⣾", "⣿", "⣷", "⣧", "⣇", "⡇", "⠇", "⠃",
];
const SPARKLE: [&str; 2] = ["⡪", "⢕"];
const BAR_FULL: &str = "⠶";
const BAR_HALF: &str = "⠖";
const BAR_TRACK: &str = "⠒";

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
        '\u{ad}' | '\u{61c}' | '\u{180e}' | '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}'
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

/// Who an agent runs on, as its badge draws it. A driver has neither title nor role.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(super) struct Badge {
    pub family: Family,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub role: Option<String>,
    pub title: Option<String>,
    pub full: bool,
}

/// The family mark: a peak for Anthropic, a ring for OpenAI and a diamond for any other.
fn mark_of_family(family: Family) -> &'static str {
    match family {
        Family::Anthropic => "⡜⢣",
        Family::OpenAi => "⢎⡱",
        Family::Neutral => "⠪⠕",
    }
}

/// The badge in `room` cells, its mark and title (or role) in `ink`, model and effort dim. Short of room the
/// effort goes first, then the model drops so the title stays whole, then the title is cut with an ellipsis. With
/// no title or role the effort drops, then the model is cut. Full access always stays.
pub(super) fn badge_runs(badge: &Badge, ink: usize, room: usize) -> Vec<Span> {
    if room < 1 {
        return Vec::new();
    }
    let glyph = mark_of_family(badge.family);
    let mark = [Span::new(glyph, ink), Span::gap(1)];
    let full: Vec<Span> = if badge.full {
        vec![Span::gap(1), Span::new(FULL_MARK, EMBER)]
    } else {
        Vec::new()
    };
    let model = badge
        .model
        .as_deref()
        .filter(|m| !m.is_empty())
        .unwrap_or(NO_MODEL);
    let effort = badge.effort.as_deref().filter(|e| !e.is_empty());
    let heading = [badge.title.as_deref(), badge.role.as_deref()]
        .into_iter()
        .flatten()
        .find(|h| !h.is_empty());
    let join = |parts: &[Span]| -> Vec<Span> {
        mark.iter()
            .chain(parts)
            .chain(&full)
            .cloned()
            .collect::<Vec<_>>()
    };
    let dim = |parts: &[&str]| Span::new(format!("{SEPARATOR}{}", parts.join(SEPARATOR)), DIM);
    let mut tries: Vec<Vec<Span>> = Vec::new();
    match heading {
        Some(h) => {
            if let Some(e) = effort {
                tries.push(join(&[Span::new(h, ink), dim(&[model, e])]));
            }
            tries.push(join(&[Span::new(h, ink), dim(&[model])]));
            tries.push(join(&[Span::new(h, ink)]));
        }
        None => {
            if let Some(e) = effort {
                tries.push(join(&[Span::new([model, e].join(SEPARATOR), DIM)]));
            }
            tries.push(join(&[Span::new(model, DIM)]));
        }
    }
    if let Some(fits) = tries.into_iter().find(|runs| width(runs) <= room) {
        return fits;
    }
    let left = room.saturating_sub(width(&mark) + width(&full));
    if left >= 1 {
        return join(&[match heading {
            Some(h) => Span::new(fit(h, left), ink),
            None => Span::new(fit(model, left), DIM),
        }]);
    }
    if !full.is_empty() && room >= cells(glyph) + width(&full) {
        return std::iter::once(Span::new(glyph, ink)).chain(full).collect();
    }
    // The warning is never cut: if it fits on its own it outranks even the family mark.
    if badge.full && room >= cells(FULL_MARK) {
        return vec![Span::new(FULL_MARK, EMBER)];
    }
    vec![Span::new(fit(glyph, room), ink)]
}

/// The mark a friend's badge opens on: the coil stepping with the crew's frames while its agent works, a dot
/// under reduced motion, a check once done and a dim cross once wilted.
pub(super) fn mark_of(mate: &Mate, now: i64, still: bool) -> Span {
    let ink = CREW + mate.color;
    match mate.state {
        State::Done => Span::new("✓", ink),
        State::Failed => Span::new("✗", DIM),
        State::Working if still => Span::new("•", ink),
        State::Working => Span::new(
            SPINNER[now.div_euclid(CREW_MS).rem_euclid(SPINNER.len() as i64) as usize],
            ink,
        ),
    }
}

/// The line over a friend's track: its mark, then its badge.
fn badge_line(mate: &Mate, room: usize, now: i64, still: bool) -> Vec<Span> {
    let lead = mark_of(mate, now, still);
    if room <= 2 {
        return vec![Span {
            text: fit(&lead.text, room),
            ink: lead.ink,
        }];
    }
    [lead, Span::gap(1)]
        .into_iter()
        .chain(badge_runs(&mate.badge, CREW + mate.color, room - 2))
        .collect()
}

/// A friend's progress track in `room` cells at `now`, indented two cells to sit under its badge. Short of room
/// the segments go first, then the milestone's name, then the indent, so the count stands alone in the smallest
/// pane. With no milestones there is no count, only a bar with a dot drifting along it.
pub(super) fn track_of(mate: &Mate, room: usize, now: i64, still: bool) -> Vec<Span> {
    if room < 1 {
        return Vec::new();
    }
    let ink = CREW + mate.color;
    let lead = Span::gap(2);
    let whole = |runs: Vec<Span>| (width(&runs) <= room).then_some(runs);
    let label = mate.label.as_str();
    let label_ink = if mate.state == State::Failed {
        EMBER
    } else {
        ink
    };
    let named = |start: Vec<Span>| -> Option<Vec<Span>> {
        if label.is_empty() {
            return None;
        }
        let left = room.checked_sub(width(&start) + 1)?;
        (left >= LABEL_MIN).then(|| {
            let mut runs = start;
            runs.push(Span::gap(1));
            runs.push(Span::new(fit(label, left), label_ink));
            runs
        })
    };
    let kept = |runs: Vec<Span>| -> Vec<Span> {
        runs.into_iter()
            .filter(|run| !run.text.is_empty())
            .collect()
    };
    if mate.total == 0 {
        let at = if still {
            0
        } else {
            now.div_euclid(SHIMMER_MS).rem_euclid(SHIMMER_CELLS as i64) as usize
        };
        let bar = if mate.state == State::Done {
            vec![Span::new(BAR_FULL.repeat(SHIMMER_CELLS), ink)]
        } else {
            vec![
                Span::new(BAR_TRACK.repeat(at), MOSS),
                Span::new(BAR_HALF, ink),
                Span::new(BAR_TRACK.repeat(SHIMMER_CELLS - at - 1), MOSS),
            ]
        };
        let indented: Vec<Span> = std::iter::once(lead).chain(bar.iter().cloned()).collect();
        return kept(
            named(indented.clone())
                .or_else(|| whole(indented))
                .or_else(|| whole(bar))
                .unwrap_or_else(|| {
                    if label.is_empty() {
                        vec![Span::new(fit(BAR_HALF, room), ink)]
                    } else {
                        vec![Span::new(fit(label, room), label_ink)]
                    }
                }),
        );
    }
    let count = Span::new(format!("{}/{}", mate.reached, mate.total), ink);
    let cheering = !still
        && mate.reached > 0
        && mate
            .grew
            .is_some_and(|at| (0..CHEER_MS).contains(&now.saturating_sub(at)));
    let fresh = if cheering { mate.reached - 1 } else { u64::MAX };
    // A segment takes a cell, so a plan with more of them than cells never shows them.
    let segments = (mate.total <= room as u64).then(|| {
        (0..mate.total)
            .map(|k| {
                if k == fresh {
                    let frame = now.div_euclid(CREW_MS).rem_euclid(SPARKLE.len() as i64);
                    Span::new(SPARKLE[frame as usize], SPROUT)
                } else if k < mate.reached {
                    Span::new(BAR_FULL, ink)
                } else {
                    Span::new(BAR_TRACK, MOSS)
                }
            })
            .collect::<Vec<_>>()
    });
    let counted = || vec![lead.clone(), count.clone()];
    let barred = segments.map(|bar| {
        let mut runs = counted();
        runs.push(Span::gap(1));
        runs.extend(bar);
        runs
    });
    kept(
        barred
            .clone()
            .and_then(named)
            .or_else(|| named(counted()))
            .or_else(|| barred.and_then(whole))
            .or_else(|| whole(counted()))
            .or_else(|| whole(vec![count.clone()]))
            .unwrap_or_else(|| vec![Span::new(fit(&count.text, room), DIM)]),
    )
}

/// The lines over the scene: each friend takes two rows (its badge, then its track under it), `per_row` friends to
/// a line, each kept to its share of the line with a blank cell after it. Every line is exactly `cols` cells.
pub(super) fn legend_of(
    lines: usize,
    per_row: usize,
    cols: usize,
    mates: &[&Mate],
    now: i64,
    still: bool,
) -> Vec<Vec<Span>> {
    let gutter = 1;
    let share = (cols.saturating_sub(2 * gutter) / per_row.max(1)).max(1);
    (0..lines)
        .map(|line| {
            let first = line / 2 * per_row;
            let mut runs = vec![Span::gap(gutter)];
            let mut used = gutter;
            for mate in mates.iter().skip(first).take(per_row) {
                let room = share - 1;
                let track = if line % 2 == 0 {
                    badge_line(mate, room, now, still)
                } else {
                    track_of(mate, room, now, still)
                };
                let spare = share.saturating_sub(width(&track));
                runs.extend(track);
                runs.push(Span::gap(spare));
                used += share;
            }
            runs.push(Span::gap(cols.saturating_sub(used)));
            runs.retain(|run| !run.text.is_empty());
            runs
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::garden::testing::T0;

    const FORMS: [&str; 3] = ["⡜⢣", "⢎⡱", "⠪⠕"];

    fn text(runs: &[Span]) -> String {
        runs.iter().map(|run| run.text.as_str()).collect()
    }
    fn titled() -> Badge {
        Badge {
            family: Family::OpenAi,
            title: Some("CLI picker and fern pref".into()),
            role: Some("implementer".into()),
            model: Some("gpt-6.3-astra".into()),
            effort: Some("xhigh".into()),
            full: false,
        }
    }
    fn mate() -> Mate {
        Mate {
            id: "a1".into(),
            color: 2,
            state: State::Working,
            reached: 0,
            total: 0,
            label: "Read the code".into(),
            start: T0,
            finished: None,
            grew: None,
            badge: titled(),
        }
    }
    fn tracked(reached: u64, total: u64, label: &str) -> Mate {
        Mate {
            reached,
            total,
            label: label.into(),
            ..mate()
        }
    }
    /// A track without its two-cell indent under the badge.
    fn body(runs: &[Span]) -> String {
        text(runs).chars().skip(2).collect()
    }

    #[test]
    fn a_titled_badge_leads_with_the_title_drops_the_role_and_keeps_model_and_effort_dim() {
        let runs = badge_runs(&titled(), CREW, 60);
        assert_eq!(
            text(&runs),
            "⢎⡱ CLI picker and fern pref · gpt-6.3-astra · xhigh"
        );
        assert!(!text(&runs).contains("implementer"));
        let ink = |wanted: &str| runs.iter().find(|r| r.text.contains(wanted)).unwrap().ink;
        assert_eq!(ink("CLI picker"), Some(CREW));
        assert_eq!(ink("gpt-6.3-astra"), Some(DIM));
        assert_eq!(ink("⢎⡱"), Some(CREW));
    }

    #[test]
    fn short_of_room_the_effort_goes_first_then_the_model_then_the_title_is_cut() {
        let at = |room| text(&badge_runs(&titled(), CREW, room));
        assert_eq!(
            at(54),
            "⢎⡱ CLI picker and fern pref · gpt-6.3-astra · xhigh"
        );
        assert_eq!(at(44), "⢎⡱ CLI picker and fern pref · gpt-6.3-astra");
        assert_eq!(at(34), "⢎⡱ CLI picker and fern pref");
        assert_eq!(at(20), "⢎⡱ CLI picker and f…");
        for room in 1..70 {
            assert!(cells(&at(room)) <= room, "{room}");
        }
    }

    #[test]
    fn untitled_badges_fall_back_to_the_role_and_drivers_cut_effort_then_model() {
        let role = Badge {
            title: None,
            ..titled()
        };
        let at = |badge: &Badge, room| text(&badge_runs(badge, CREW, room));
        assert_eq!(at(&role, 60), "⢎⡱ implementer · gpt-6.3-astra · xhigh");
        assert_eq!(at(&role, 34), "⢎⡱ implementer · gpt-6.3-astra");
        assert_eq!(at(&role, 16), "⢎⡱ implementer");
        let driver = Badge {
            family: Family::Anthropic,
            model: Some("claude-opus-5-5".into()),
            effort: Some("high".into()),
            ..Badge::default()
        };
        assert_eq!(at(&driver, 30), "⡜⢣ claude-opus-5-5 · high");
        assert_eq!(at(&driver, 20), "⡜⢣ claude-opus-5-5");
        assert_eq!(at(&driver, 12), "⡜⢣ claude-o…");
        // A badge never says anything of an empty title or role.
        let empty = Badge {
            title: Some(String::new()),
            role: Some(String::new()),
            ..driver
        };
        assert_eq!(at(&empty, 30), "⡜⢣ claude-opus-5-5 · high");
    }

    #[test]
    fn full_access_always_shows_in_ember_and_an_unknown_model_says_so() {
        let full = Badge {
            full: true,
            ..titled()
        };
        let runs = badge_runs(&full, CREW, 20);
        assert_eq!(text(&runs), "⢎⡱ CLI picke… ! full");
        assert_eq!(
            runs.iter().find(|r| r.text == FULL_MARK).unwrap().ink,
            Some(EMBER)
        );
        // Down to the last cells the mark of full access is kept ahead of the title, and then of the family mark.
        for room in cells(FULL_MARK)..40 {
            assert!(
                text(&badge_runs(&full, CREW, room)).ends_with(FULL_MARK),
                "{room}"
            );
        }
        assert_eq!(text(&badge_runs(&full, CREW, 6)), "! full");
        assert_eq!(text(&badge_runs(&full, CREW, 8)), "! full");
        assert_eq!(text(&badge_runs(&full, CREW, 9)), "⢎⡱ ! full");
        assert_eq!(text(&badge_runs(&full, CREW, 11)), "⢎⡱ … ! full");
        assert_eq!(text(&badge_runs(&full, CREW, 3)), "⢎⡱");
        let unknown = Badge {
            family: Family::Anthropic,
            ..Badge::default()
        };
        assert_eq!(
            text(&badge_runs(&unknown, CREW, 40)),
            "⡜⢣ model not reported"
        );
        assert!(badge_runs(&unknown, CREW, 0).is_empty());
        assert_eq!(text(&badge_runs(&unknown, CREW, 1)), "…");
    }

    #[test]
    fn every_family_mark_is_two_braille_cells_in_the_scenes_own_style() {
        for family in [Family::Anthropic, Family::OpenAi, Family::Neutral] {
            let mark = mark_of_family(family);
            assert_eq!(cells(mark), 2);
            assert!(mark.chars().all(|c| ('\u{2800}'..='\u{28ff}').contains(&c)));
            assert!(FORMS.contains(&mark));
        }
    }

    #[test]
    fn a_track_counts_its_milestones_in_the_friends_color_and_names_the_one_it_is_on() {
        let none = track_of(&tracked(0, 5, "Read the code"), 40, T0, true);
        assert_eq!(text(&none), "  0/5 ⠒⠒⠒⠒⠒ Read the code");
        let some = track_of(&tracked(3, 5, "Write it up"), 40, T0, true);
        assert_eq!(text(&some), "  3/5 ⠶⠶⠶⠒⠒ Write it up");
        let ink = |wanted: &str| {
            some.iter()
                .filter(|r| r.text == wanted)
                .map(|r| r.ink)
                .collect::<Vec<_>>()
        };
        assert_eq!(ink("⠶"), [Some(CREW + 2); 3]);
        assert_eq!(ink("⠒"), [Some(MOSS); 2]);
        assert_eq!(ink("Write it up"), [Some(CREW + 2)]);
        let all = Mate {
            state: State::Done,
            label: "frond".into(),
            ..tracked(5, 5, "")
        };
        assert_eq!(text(&track_of(&all, 40, T0, true)), "  5/5 ⠶⠶⠶⠶⠶ frond");
        // Wilted, the word is ember and the segments stay where it stopped.
        let wilted = Mate {
            state: State::Failed,
            label: "wilted".into(),
            ..tracked(2, 5, "")
        };
        let runs = track_of(&wilted, 40, T0, true);
        assert_eq!(text(&runs), "  2/5 ⠶⠶⠒⠒⠒ wilted");
        assert_eq!(runs.last().unwrap().ink, Some(EMBER));
        assert_eq!(runs[0].ink, None);
    }

    #[test]
    fn with_no_milestones_the_track_claims_no_share_only_a_shimmer_drifting_along_its_bar() {
        let at = |ms: i64| body(&track_of(&mate(), 40, T0 + ms, false));
        let seen: std::collections::BTreeSet<String> = (0..6).map(|s| at(s * 1000)).collect();
        assert!(seen.len() > 2);
        for one in &seen {
            assert!(!one.chars().any(|c| c.is_ascii_digit()));
            assert!(one.ends_with(" Read the code"));
            assert_eq!(one.matches('⠖').count(), 1);
            assert!(!one.contains('⠶'));
        }
        // It drifts slowly: the same for a whole second, and holds still under reduced motion.
        assert_eq!(at(1000), at(1999));
        assert_eq!(
            body(&track_of(&mate(), 40, T0 + 1000, true)),
            "⠖⠒⠒⠒ Read the code"
        );
        let done = Mate {
            state: State::Done,
            label: "frond".into(),
            ..mate()
        };
        assert_eq!(text(&track_of(&done, 40, T0, false)), "  ⠶⠶⠶⠶ frond");
    }

    #[test]
    fn short_of_room_the_segments_go_first_then_the_name_then_the_indent() {
        let one = tracked(3, 5, "Write it up");
        let at = |room| text(&track_of(&one, room, T0, true));
        assert_eq!(at(16), "  3/5 Write it…");
        assert_eq!(at(9), "  3/5");
        assert_eq!(at(5), "  3/5");
        assert_eq!(at(4), "3/5");
        assert_eq!(at(3), "3/5");
        assert_eq!(at(2), "3…");
        assert_eq!(at(1), "…");
        assert!(track_of(&one, 0, T0, true).is_empty());
        let bare = |room| text(&track_of(&mate(), room, T0, true));
        assert_eq!(bare(9), "  ⠖⠒⠒⠒");
        assert_eq!(bare(5), "⠖⠒⠒⠒");
        // With no room for the bar the word is what is left.
        assert_eq!(bare(3), "Re…");
    }

    #[test]
    fn a_milestone_just_reached_sparkles_in_sprout_a_moment_then_settles() {
        let grew = T0 + 5 * 60_000;
        let one = Mate {
            grew: Some(grew),
            ..tracked(2, 4, "Read the code")
        };
        let sparkle = track_of(&one, 40, grew + CREW_MS, false);
        assert!(
            sparkle
                .iter()
                .any(|r| SPARKLE.contains(&r.text.as_str()) && r.ink == Some(SPROUT))
        );
        assert!(body(&sparkle).starts_with("2/4 ⠶"));
        // It flickers between two glyphs with the crew's frames.
        let glyph = |ms| {
            let runs = track_of(&one, 40, grew + ms, false);
            runs.iter()
                .find(|r| SPARKLE.contains(&r.text.as_str()))
                .map(|r| r.text.clone())
        };
        assert_ne!(glyph(0), glyph(CREW_MS));
        assert_eq!(glyph(0), glyph(2 * CREW_MS));
        let settled = track_of(&one, 40, grew + 10_000, false);
        assert_eq!(body(&settled), "2/4 ⠶⠶⠒⠒ Read the code");
        // Not before it happened, and not under reduced motion.
        assert_eq!(
            body(&track_of(&one, 40, grew - 1, false)),
            "2/4 ⠶⠶⠒⠒ Read the code"
        );
        assert_eq!(
            body(&track_of(&one, 40, grew + CREW_MS, true)),
            "2/4 ⠶⠶⠒⠒ Read the code"
        );
    }

    #[test]
    fn every_track_fits_its_share_and_the_indent_goes_before_the_count_is_ever_cut() {
        for state in [State::Working, State::Done, State::Failed] {
            for total in [0, 3, 12, 5_000_000_000] {
                let one = Mate {
                    state,
                    reached: if state == State::Done {
                        total
                    } else {
                        total.min(1)
                    },
                    total,
                    label: "Find the timer API".into(),
                    ..mate()
                };
                let count = format!("{}/{}", one.reached, one.total);
                for room in 1..=60 {
                    for still in [false, true] {
                        let line = text(&track_of(&one, room, T0 + 3 * CREW_MS, still));
                        assert!(cells(&line) <= room, "{state:?} {total} at {room}: {line}");
                        if total == 0 {
                            continue;
                        }
                        if cells(&count) <= room {
                            assert!(line.contains(&count), "{room}: {line}");
                        }
                        assert_eq!(
                            line.starts_with("  "),
                            cells(&count) + 2 <= room,
                            "{room}: {line}"
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn a_marks_cell_and_a_gap_open_every_badge_so_each_count_lines_up_under_it() {
        for glyph in SPINNER.iter().chain(&["•", "✓", "✗"]) {
            assert_eq!(cells(glyph), 1);
        }
        let states = [State::Working, State::Done, State::Failed];
        let friends: Vec<Mate> = states
            .iter()
            .enumerate()
            .map(|(i, &state)| Mate {
                id: format!("a{i}"),
                color: i,
                state,
                reached: if state == State::Done { 3 } else { 1 },
                total: 3,
                ..mate()
            })
            .collect();
        for still in [false, true] {
            let refs: Vec<&Mate> = friends.iter().collect();
            let legend = legend_of(6, 1, 44, &refs, T0 + 3 * CREW_MS, still);
            for (i, mate) in refs.iter().enumerate() {
                let (badge, track) = (text(&legend[i * 2]), text(&legend[i * 2 + 1]));
                let shown = badge.trim_start();
                let mark = match (mate.state, still) {
                    (State::Done, _) => "✓",
                    (State::Failed, _) => "✗",
                    (State::Working, true) => "•",
                    (State::Working, false) => {
                        SPINNER.iter().find(|g| shown.starts_with(**g)).unwrap()
                    }
                };
                assert!(shown.starts_with(mark), "{badge}");
                assert_eq!(shown.chars().nth(1), Some(' '));
                // The count starts two cells after the mark, which is under the family mark's start.
                assert_eq!(
                    track
                        .find(char::is_numeric)
                        .map(|at| track[..at].chars().count()),
                    Some(3),
                    "{track}"
                );
                assert_eq!(
                    badge.chars().skip(3).take(2).collect::<String>(),
                    mark_of_family(mate.badge.family)
                );
            }
        }
    }

    #[test]
    fn the_mark_is_the_coil_a_dot_a_check_or_a_dim_cross() {
        let tone = CREW + 2;
        let working = tracked(1, 4, "");
        let glyphs: Vec<Span> = (0..SPINNER.len() as i64)
            .map(|k| mark_of(&working, T0 + k * CREW_MS, false))
            .collect();
        assert!(glyphs.iter().all(|g| g.ink == Some(tone)));
        // A full turn of the coil, one glyph a frame, in the coil's own order.
        let start = SPINNER.iter().position(|g| *g == glyphs[0].text).unwrap();
        for (k, glyph) in glyphs.iter().enumerate() {
            assert_eq!(glyph.text, SPINNER[(start + k) % SPINNER.len()]);
        }
        // Within a frame it holds, so nothing ticks between the crew timer's frames.
        assert_eq!(
            mark_of(&working, T0 + 10, false),
            mark_of(&working, T0 + CREW_MS - 10, false)
        );
        assert_eq!(
            mark_of(&working, T0 + 7 * CREW_MS, true),
            Span::new("•", tone)
        );
        let done = Mate {
            state: State::Done,
            ..working.clone()
        };
        let failed = Mate {
            state: State::Failed,
            ..working
        };
        for ms in [0, 250, 500, 1250] {
            for still in [false, true] {
                assert_eq!(mark_of(&done, T0 + ms, still), Span::new("✓", tone));
                assert_eq!(mark_of(&failed, T0 + ms, still), Span::new("✗", DIM));
            }
        }
    }

    #[test]
    fn friends_share_a_line_each_to_its_share_and_every_line_is_the_whole_pane() {
        let friends: Vec<Mate> = (0..5)
            .map(|i| Mate {
                id: format!("a{i}"),
                color: i,
                ..tracked(i as u64, 5, "Write it up")
            })
            .collect();
        let refs: Vec<&Mate> = friends.iter().collect();
        for cols in [16, 24, 33, 44, 60, 120] {
            for per_row in [1, 2, 3] {
                let lines = refs.len().div_ceil(per_row) * 2;
                let legend = legend_of(lines, per_row, cols, &refs, T0, false);
                assert_eq!(legend.len(), lines);
                for line in &legend {
                    assert_eq!(width(line), cols, "{cols}/{per_row}: {}", text(line));
                    assert!(line.iter().all(|r| !r.text.is_empty()));
                }
                // The first friends fill the first line, a share each, as far as a share holds a count.
                let share = (cols - 2) / per_row;
                if share < 8 {
                    continue;
                }
                let first = text(&legend[1]);
                assert!(first.starts_with("   0/5"), "{first}");
                if per_row > 1 {
                    assert!(
                        first.chars().skip(1 + share).take(2).all(|c| c == ' '),
                        "{first}"
                    );
                    assert!(first.contains("1/5"));
                }
            }
        }
        // A friend that is not there leaves its share blank, and the line is still whole.
        let legend = legend_of(2, 3, 60, &refs[..1], T0, false);
        assert_eq!(width(&legend[0]), 60);
    }

    #[test]
    fn wire_text_is_made_safe_before_it_is_drawn() {
        assert_eq!(clean("Read the code"), "Read the code");
        assert_eq!(clean("  a \t b\n\nc  "), "a b c");
        assert_eq!(clean("esc\u{1b}[31mred\u{7}\u{0}x"), "esc [31mred x");
        assert_eq!(clean("\u{9b}31m"), "31m");
        // Marks that draw nothing, or draw backwards, go: nothing can hide text from the person reading it.
        assert_eq!(
            clean("a\u{202e}b\u{200b}c\u{2066}d\u{feff}e\u{ad}f"),
            "abcdef"
        );
        assert_eq!(clean("tag\u{e0041}\u{e0042}s"), "tags");
        assert_eq!(clean("日本語 ☘ ok"), "日本語 ☘ ok");
        assert_eq!(clean("\u{1b}\u{7}"), "");
        for hostile in [
            "\u{1b}]0;title\u{7}",
            "\u{1b}[2J",
            "a\r\nb",
            "\u{85}",
            "\u{2028}",
        ] {
            assert!(!clean(hostile).chars().any(char::is_control), "{hostile:?}");
        }
    }
}
