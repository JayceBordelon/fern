//! Only the current action is decompressed. Each frame replaces changed rows.
use super::{Duration, Instant, Run};
use flate2::read::GzDecoder;
use rand::seq::IteratorRandom;
use std::collections::{BTreeMap, VecDeque};
use std::io::Read;

type Row = Vec<(usize, String)>;
type Frame = (u64, BTreeMap<usize, Row>);
struct Clip {
    width: usize,
    height: usize,
    level: usize,
    action: &'static str,
    start: usize,
    end: usize,
}
const DATA: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/animation.bin"));
static CLIPS: &[Clip] = include!(concat!(env!("OUT_DIR"), "/clips.rs"));
pub(super) const SIZES: &[(usize, usize)] = &[
    (16, 7),
    (18, 8),
    (22, 8),
    (26, 8),
    (30, 12),
    (38, 16),
    (32, 20),
    (44, 22),
    (58, 26),
];

impl Clip {
    fn frames(&self) -> VecDeque<Frame> {
        // Decode in blocks, then let serde_json scan the contiguous bytes.
        let mut decoded = Vec::new();
        GzDecoder::new(&DATA[self.start..self.end])
            .read_to_end(&mut decoded)
            .expect("invalid compressed garden artwork");
        serde_json::from_slice(&decoded).expect("invalid garden artwork")
    }
}
fn actions(size: usize, level: usize) -> impl Iterator<Item = &'static Clip> {
    CLIPS
        .iter()
        .filter(move |c| c.level == level && (c.width, c.height) == SIZES[size])
}

#[derive(Default)]
pub(super) struct Scene {
    run: String,
    size: usize,
    level: usize,
    prunes: u64,
    growing: bool,
    action: &'static str,
    started: Option<Instant>,
    buddy_seen: bool,
    rows: Vec<Row>,
    frames: VecDeque<Frame>,
    pub(super) due: Option<Instant>,
}

impl Scene {
    pub(super) fn cutting(&self) -> bool {
        self.action == "prune"
    }

    fn load(&mut self, clip: &'static Clip) {
        self.action = clip.action;
        self.level = clip.level;
        self.rows.resize_with(clip.height, Vec::new);
        self.frames = clip.frames();
    }

    fn next_action(&mut self, now: Instant) -> &'static Clip {
        let available = || actions(self.size, self.level);
        if !self.buddy_seen
            && (10..15).contains(&self.level)
            && self
                .started
                .is_some_and(|t| now.duration_since(t) >= Duration::from_secs(360))
            && let Some(buddy) = available().find(|c| c.action == "buddy")
        {
            self.buddy_seen = true;
            return buddy;
        }
        available()
            .filter(|c| !matches!(c.action, "prune" | "buddy") && c.action != self.action)
            .choose(&mut rand::thread_rng())
            .expect("garden action")
    }

    pub(super) fn show(
        &mut self,
        id: &str,
        run: &Run,
        size: usize,
        still: bool,
        now: Instant,
    ) -> &[Row] {
        let level = (run.fill.unwrap_or(0).min(1000) as usize + 25) / 50;
        let new_run = self.started.is_none() || self.run != id;
        let reset = new_run || self.size != size || self.due.is_none() != still;
        if new_run {
            self.run = id.to_owned();
            self.started = Some(now);
            self.buddy_seen = false;
        }
        let prune = !reset && !still && self.prunes != run.prunes;
        self.size = size;
        self.prunes = run.prunes;
        let cutting = self.cutting();
        if prune {
            self.load(
                actions(size, self.level)
                    .find(|c| c.action == "prune")
                    .unwrap(),
            );
        } else if reset || (still && level != self.level) {
            self.load(actions(size, level).find(|c| c.action == "water").unwrap());
        } else if !cutting && level != self.level {
            // A stream of fresh readings should not advance the animation faster than its clock.
            if self.growing && self.due.is_some_and(|d| d > now) {
                return &self.rows;
            }
            let step = if self.level < level {
                self.level + 1
            } else {
                self.level - 1
            };
            self.load(actions(size, step).find(|c| c.action == "water").unwrap());
        } else if self.due.is_none_or(|d| d > now) {
            return &self.rows;
        } else if self.frames.is_empty() {
            let next = if cutting {
                actions(size, level).find(|c| c.action == "water").unwrap()
            } else {
                self.next_action(now)
            };
            self.load(next);
        }
        let (ms, changes) = self.frames.pop_front().expect("empty garden action");
        for (index, row) in changes {
            self.rows[index] = row;
        }
        self.growing = self.action != "prune" && self.level != level;
        let delay = if self.growing { 500 } else { ms };
        self.due = (!still).then(|| now + Duration::from_millis(delay));
        if still {
            self.frames.clear();
        }
        &self.rows
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use unicode_width::UnicodeWidthStr;
    #[test]
    fn every_animation_fits_and_begins_with_a_complete_frame() {
        let palette = super::super::View::new(true, true).palette;
        for size in 0..SIZES.len() {
            for level in 0..=20 {
                let mut names = std::collections::HashSet::new();
                for clip in actions(size, level) {
                    assert!(names.insert(clip.action));
                    let frames = clip.frames();
                    assert_eq!(frames[0].1.len(), clip.height);
                    for (delay, changes) in frames {
                        assert!(delay >= 125);
                        for (y, row) in changes {
                            assert!(y < clip.height);
                            assert_eq!(
                                row.iter().map(|(_, s)| s.width()).sum::<usize>(),
                                clip.width
                            );
                            assert!(row.iter().all(|(tone, s)| *tone < palette.len()
                                && !s.chars().any(char::is_control)));
                        }
                    }
                }
                assert!(names.len() >= 17 && names.contains("water") && names.contains("prune"));
            }
        }
    }
    #[test]
    fn growth_follows_the_timer_and_reduced_motion_skips_the_transition() {
        let mut scene = Scene::default();
        let mut run = Run::default();
        let now = Instant::now();
        scene.show("r", &run, 2, false, now);
        run.fill = Some(700);
        for _ in 0..10 {
            scene.show("r", &run, 2, false, now);
        }
        assert_eq!(scene.level, 1);
        assert_eq!(scene.due, Some(now + Duration::from_millis(500)));
        scene.show("r", &run, 2, false, scene.due.unwrap());
        assert_eq!(scene.level, 2);
        scene.show("r", &run, 2, true, now);
        assert_eq!(scene.level, 14);
        assert!(scene.due.is_none());
    }

    #[test]
    fn prune_interrupts_and_ends_at_latest_level() {
        let mut scene = Scene::default();
        let mut run = Run {
            fill: Some(951),
            ..Run::default()
        };
        let now = Instant::now();
        scene.show("run", &run, 2, false, now);
        assert_eq!(scene.level, 19);
        run.fill = Some(50);
        run.prunes += 1;
        scene.show("run", &run, 2, false, now);
        assert_eq!(scene.action, "prune");
        run.fill = Some(125);
        for _ in 0..100 {
            scene.show("run", &run, 2, false, scene.due.unwrap());
            if scene.action != "prune" {
                break;
            }
        }
        assert_eq!((scene.action, scene.level), ("water", 3));
        run.prunes += 1;
        scene.show("run", &run, 2, true, now);
        assert!(scene.frames.is_empty() && scene.due.is_none());
    }
    #[test]
    fn buddy_appears_after_six_minutes_once() {
        let mut scene = Scene::default();
        let run = Run {
            fill: Some(600),
            ..Run::default()
        };
        let now = Instant::now();
        scene.show("r1", &run, 7, false, now);
        assert_ne!(scene.next_action(now).action, "buddy");
        let later = now + Duration::from_secs(360);
        assert_eq!(scene.next_action(later).action, "buddy");
        assert_ne!(scene.next_action(later).action, "buddy");
    }
}
