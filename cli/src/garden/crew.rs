//! The crew: a friend for each running agent, up to eight, each the tiny `⢞⡳` gardener in its own color. A friend
//! walks in from the nearer edge to a station by the fern's crown, is at work there, cheers when its agent reaches a
//! milestone, and waves goodbye (or sits quietly, if it wilted) before walking off. Everything follows from the
//! board and the clock alone, so a test can draw any moment of it.
use super::{
    CREW, DIM, Member, SECONDARY, SPROUT,
    legend::{Badge, CHEER_MS, ENTRY_MIN, clean},
    scene_size,
};
use std::collections::BTreeMap;

/// At most this many friends are drawn at once, the rest are counted in a `+n`.
pub(super) const CREW_MAX: usize = 8;
/// A crew frame: four a second. A friend walks in and off two dots a frame.
pub(super) const CREW_MS: i64 = 250;
const WALK_STEP: i32 = 2;
/// A friend's body is this many dots wide, and stands this far from the next.
const W: i32 = 4;
const GAP: i32 = 2;
/// At its station a friend works at one chore after another, and blinks now and then.
const CHORE_MS: i64 = 7000;
const BLINK_EVERY_MS: i64 = 4500;
/// How high a friend hops, in dots, frame by frame while it cheers a milestone.
const HOPS: [i32; 6] = [0, 2, 3, 2, 0, 0];
/// A finished friend waves for the moment, stands a beat, then walks off the nearer edge.
const MOMENT_MS: i64 = 2500;
const BEAT_MS: i64 = 1500;
/// Friends share a line only when lines of their own would take more than this share of the body.
const LEGEND_SHARE: f64 = 0.25;
/// The crown stands this far across the scene.
const CROWN_AT: f64 = 0.56;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum State {
    Working,
    Done,
    Failed,
}

/// A friend as drawn: its color, where its agent stands, its milestones reached of all (none declared is 0 of 0),
/// the milestone or word it is on, when its agent started and ended, when it last reached a milestone, and its badge.
#[derive(Clone, Debug)]
pub(super) struct Mate {
    pub id: String,
    pub color: usize,
    pub state: State,
    pub reached: u64,
    pub total: u64,
    pub label: String,
    pub start: i64,
    pub finished: Option<i64>,
    pub grew: Option<i64>,
    pub badge: Badge,
}
impl Mate {
    /// What a member of a run shows, or nothing while its agent has not started. All wire text is cleaned here.
    pub(super) fn of(id: &str, m: &Member) -> Option<Self> {
        let start = m.started?;
        let state = match (m.end, m.failed) {
            (None, _) => State::Working,
            (Some(_), true) => State::Failed,
            (Some(_), false) => State::Done,
        };
        let (reached, total) = m.progress.unwrap_or((0, 0));
        let text = |s: &Option<String>| s.as_deref().map(clean).filter(|s| !s.is_empty());
        Some(Self {
            id: clean(id),
            color: 0,
            state,
            reached: if state == State::Done { total } else { reached },
            total,
            label: match state {
                State::Done => "frond".into(),
                State::Failed => "wilted".into(),
                State::Working if reached < total => clean(&m.label),
                State::Working => String::new(),
            },
            start,
            finished: m.end,
            grew: m.grew,
            badge: Badge {
                family: m.family,
                model: text(&m.model),
                effort: text(&m.effort),
                role: text(&m.role),
                title: text(&m.title),
                full: m.full,
            },
        })
    }
}

/// How long a finished friend stays in the scene: its moment, a beat and its walk off the nearer edge, from as far
/// in as a friend can stand.
pub(super) fn leave_ms(cols: usize) -> i64 {
    MOMENT_MS + BEAT_MS + (cols as i64 + 10 + 1) / 2 * CREW_MS
}

/// When each friend leaves the scene with its station and its line: never while it works, otherwise once it has
/// walked off, or, while another finished friend is still on its way out, with that one, so the scene is laid out
/// afresh only once nobody is mid-goodbye.
pub(super) fn leave_times(cards: &[Mate], cols: usize) -> Vec<i64> {
    let hold = leave_ms(cols);
    let mut times = vec![i64::MAX; cards.len()];
    let mut ends: Vec<_> = cards
        .iter()
        .enumerate()
        .filter(|(_, card)| card.state != State::Working)
        .filter_map(|(index, card)| card.finished.map(|end| (end, index)))
        .collect();
    ends.sort_unstable();
    let mut previous = None;
    for (end, index) in ends.into_iter().rev() {
        let deadline = end.saturating_add(hold);
        let at = match previous {
            Some((next, at)) if next < deadline => at,
            _ => deadline,
        };
        times[index] = at;
        previous = Some((end, at));
    }
    times
}

/// Gives every friend its crew color. A friend keeps the one it was given while that is free, and one without takes
/// the first color nobody holds. The caller keeps the colors for workers still on screen.
pub(super) fn assign(
    colors: &mut BTreeMap<(String, String), usize>,
    run: &str,
    cards: &mut [Mate],
) {
    let key = |card: &Mate| (run.to_owned(), card.id.clone());
    let mut taken = [false; CREW_MAX];
    let mut kept = vec![false; cards.len()];
    for (i, card) in cards.iter_mut().enumerate() {
        if let Some(&c) = colors.get(&key(card))
            && c < CREW_MAX
            && !taken[c]
        {
            taken[c] = true;
            card.color = c;
            kept[i] = true;
        }
    }
    for (i, card) in cards.iter_mut().enumerate() {
        if !kept[i] {
            card.color = taken.iter().position(|t| !t).unwrap_or(i % CREW_MAX);
            taken[card.color] = true;
        }
    }
    for card in cards.iter() {
        colors.insert(key(card), card.color);
    }
}

/// Where a friend may stand to work: a spot on the ground in the pane, in dots across.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Station {
    pub x: i32,
    pub facing: i32,
}

/// Where the fern's crown stands in a pane `cols` wide, in dots: its scene is centered and the crown is 56% across.
pub(super) fn crown(cols: usize, size: usize) -> i32 {
    let w = super::scene::SIZES[size].0 as i32;
    2 * ((cols as i32 - w) / 2) + (f64::from(w * 2) * CROWN_AT).round() as i32
}

/// Where friends may stand, in the order they are taken: on the ground either side of the crown, nearest first, and
/// in front of it only last, so even a shrub stays in view. Each is a friend and a gap apart, on an even dot so it
/// sits square in its cells, and faces the fern. At most eight.
pub(super) fn stations(cols: usize, crown: i32) -> Vec<Station> {
    let width = cols as i32 * 2;
    let pitch = W + GAP;
    let (min, max) = (2, width - W - 2);
    let reach = (width + pitch - 1) / pitch;
    let mut found: Vec<(i32, Station)> = Vec::new();
    for k in -reach..=reach {
        let at = f64::from(crown - W / 2 + k * pitch) / 2.0;
        let x = 2 * (at + 0.5).floor() as i32;
        if x < min || x > max {
            continue;
        }
        let rank = if k == 0 {
            i32::MAX
        } else {
            k.abs() * 2 + i32::from(k < 0)
        };
        let facing = if x + W / 2 <= crown { 1 } else { -1 };
        found.push((rank, Station { x, facing }));
    }
    found.sort_by_key(|(rank, _)| *rank);
    found
        .into_iter()
        .take(CREW_MAX)
        .map(|(_, station)| station)
        .collect()
}

/// Each friend's station: the one its color names while the scene has it, so it keeps its place as others come and
/// go, else the first one free.
fn slots_for(stations: &[Station], colors: &[usize]) -> Vec<Station> {
    let mut taken = vec![false; stations.len()];
    let own: Vec<Option<usize>> = colors
        .iter()
        .map(|&color| {
            (color < stations.len() && !taken[color]).then(|| {
                taken[color] = true;
                color
            })
        })
        .collect();
    own.into_iter()
        .filter_map(|index| {
            let at = index.or_else(|| taken.iter().position(|t| !t))?;
            taken[at] = true;
            stations.get(at).copied()
        })
        .collect()
}

/// The pane body for `colors.len()` friends in start order, `cols` by `rows`: as many as fit, up to eight, with two
/// rows per line of friends over the scene (as few to a line as LEGEND_SHARE allows) and a station each. Too small
/// for even one, the garden stands alone with the count, and too small for that, nothing but the count.
#[derive(Debug)]
pub(super) struct Plan {
    /// Rows of words over the scene.
    pub legend: usize,
    /// Friends to a line.
    pub per_row: usize,
    /// The scene's size class, none when there is no room for it.
    pub main: Option<usize>,
    pub slots: Vec<Station>,
    /// Friends out of view.
    pub more: usize,
}

pub(super) fn plan(cols: usize, rows: usize, colors: &[usize]) -> Plan {
    let count = colors.len();
    let fits = (cols.saturating_sub(2) / ENTRY_MIN).max(1);
    for shown in (1..=count.min(CREW_MAX)).rev() {
        let most = ((rows as f64 * LEGEND_SHARE / 2.0).floor() as usize).max(1);
        let per_row = fits.min(shown.div_ceil(most)).max(1);
        let legend = shown.div_ceil(per_row) * 2;
        let Some(main) = rows
            .checked_sub(legend)
            .and_then(|left| scene_size(cols, left))
        else {
            continue;
        };
        let stations = stations(cols, crown(cols, main));
        if stations.len() >= shown {
            return Plan {
                legend,
                per_row,
                main: Some(main),
                slots: slots_for(&stations, &colors[..shown]),
                more: count - shown,
            };
        }
    }
    Plan {
        legend: 0,
        per_row: 1,
        main: scene_size(cols, rows),
        slots: Vec::new(),
        more: count,
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Legs {
    Stand,
    Stride,
    Sit,
    Kneel,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Face {
    Open,
    Blink,
    Happy,
    Sleepy,
}
/// A friend's arms at its size: most poses leave them at its sides, where they are part of its body.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Arms {
    Rest,
    Up,
    Palm,
    Push,
    Wave,
    Wag,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Chore {
    Water,
    Mist,
    Soil,
    Tie,
    Unroll,
    Sweep,
}

/// A friend's pose: where its body's left edge is in dots, which way it faces, and what its legs, face and arms do.
/// `gy` is where its eyes look, -1 up, 0 ahead or 1 down. `hop` is how many dots it is off the ground.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Pose {
    pub x: i32,
    pub facing: i32,
    pub legs: Legs,
    pub face: Face,
    pub gy: i32,
    pub arms: Arms,
    pub hop: i32,
    pub chore: Option<Chore>,
    pub beat: i64,
}
impl Pose {
    const STAND: Pose = Pose {
        x: 0,
        facing: -1,
        legs: Legs::Stand,
        face: Face::Open,
        gy: 0,
        arms: Arms::Rest,
        hop: 0,
        chore: None,
        beat: 0,
    };

    /// A friend standing at `x` dots, facing `facing`.
    #[cfg(test)]
    pub(super) fn standing(x: i32, facing: i32) -> Self {
        Self {
            x,
            facing,
            ..Self::STAND
        }
    }

    fn sx(&self, lx: i32) -> i32 {
        if self.facing == 1 {
            self.x + lx
        } else {
            self.x + W - 1 - lx
        }
    }

    /// The body's first row, in dots from the top of the friends' cell row: the legs and the body stand on the
    /// ground at its bottom, a sitting friend a dot lower, a hop that many dots higher.
    fn top(&self) -> i32 {
        let legs = i32::from(self.legs != Legs::Sit);
        4 - legs - 2 - self.hop
    }

    /// The front and back hand, in the body's own dots.
    fn hands(&self) -> ((i32, i32), (i32, i32)) {
        match self.arms {
            Arms::Rest => ((3, 1), (0, 1)),
            Arms::Up => ((3, -1), (0, -1)),
            Arms::Palm => ((4, 0), (0, 1)),
            Arms::Push => ((4, 1), (0, 1)),
            Arms::Wave => ((4, -1), (0, 1)),
            Arms::Wag => ((4, 0), (0, 1)),
        }
    }

    /// The friend's dots: `⢞⡳`, a two dot sprout, a round head, two eyes low and close, two feet, with arms drawn
    /// from the shoulder to the hand. Eyes are cut out of the head, so a closed eye is a solid head, and looking
    /// down moves them onto the feet.
    fn dots(&self) -> Vec<(i32, i32)> {
        let mut marks: Vec<(i32, i32)> = Vec::with_capacity(24);
        marks.extend((0..2).flat_map(|y| (0..4).map(move |x| (x, y))));
        marks.extend([(1, -1), (2, -1)]);
        marks.extend(match self.legs {
            Legs::Stand => vec![(1, 2), (2, 2)],
            Legs::Stride => vec![(0, 2), (2, 2)],
            Legs::Kneel => vec![(0, 2), (3, 2)],
            Legs::Sit => Vec::new(),
        });
        let (front, back) = self.hands();
        marks.extend(segment((3, 1), front));
        marks.extend(segment((0, 1), back));
        if matches!(self.face, Face::Open | Face::Happy) {
            let gy = if self.face == Face::Open { self.gy } else { 0 };
            marks.retain(|m| *m != (1, 1 + gy) && *m != (2, 1 + gy));
        }
        marks.sort_unstable();
        marks.dedup();
        let top = self.top();
        marks
            .into_iter()
            .map(|(lx, ly)| (self.sx(lx), top + ly))
            .collect()
    }

    /// What a chore puts in the air: a fine mist off the sprayer, soil or dust jumping where it pats or sweeps, and
    /// the stake it ties a stem to. A watering can's drops fall too short a way at this size to show.
    fn effects(&self, yard: &mut Yard) {
        let Some(chore) = self.chore else { return };
        let (hand, _) = self.hands();
        let hot = (self.sx(hand.0), self.top() + hand.1);
        let soil = 3;
        match chore {
            Chore::Mist => {
                for j in 0..4 {
                    let reach = 1 + (self.beat + 2 * j).rem_euclid(6) as i32;
                    let y = hot.1 + (self.beat + j).rem_euclid(3) as i32 - 1;
                    yard.put(hot.0 + self.facing * reach, y, LAYER_WATER);
                }
            }
            Chore::Soil | Chore::Sweep if self.beat % 2 == 0 => {
                for (dx, dy) in [(1, -1), (3, -2), (2, -3)] {
                    yard.put(hot.0 + self.facing * dx, soil + dy, LAYER_SPECK);
                }
            }
            Chore::Tie => {
                let x = self.sx(W) + self.facing;
                for y in self.top() - 1..4 {
                    yard.put(x, y, LAYER_TOOL);
                }
            }
            _ => {}
        }
    }
}

/// The dots from `a` to `b`, with no gaps.
fn segment(a: (i32, i32), b: (i32, i32)) -> Vec<(i32, i32)> {
    let (mut x, mut y) = a;
    let (dx, dy) = ((b.0 - x).abs(), -(b.1 - y).abs());
    let (sx, sy) = (if x < b.0 { 1 } else { -1 }, if y < b.1 { 1 } else { -1 });
    let mut err = dx + dy;
    let mut out = vec![(x, y)];
    while (x, y) != b {
        let e2 = 2 * err;
        if e2 >= dy {
            err += dy;
            x += sx;
        }
        if e2 <= dx {
            err += dx;
            y += sy;
        }
        out.push((x, y));
    }
    out
}

/// How the fern is doing, which sets the chores: near full it is watered and propped up, a young shrub after a
/// pruning is replanted, and while it is pruned the friends sweep up the clippings.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct Need {
    pub wilting: bool,
    pub young: bool,
    pub pruning: bool,
}

/// The chore for a roll from 0 to 1, with the chances each has for the fern's need.
fn chore_of(need: Need, roll: f64) -> Chore {
    use Chore::*;
    let list: &[(Chore, u32)] = if need.pruning {
        &[(Sweep, 1)]
    } else if need.wilting {
        &[(Water, 3), (Tie, 3), (Mist, 1), (Soil, 1)]
    } else if need.young {
        &[(Soil, 3), (Water, 2), (Unroll, 1), (Mist, 1)]
    } else {
        &[(Water, 2), (Mist, 2), (Unroll, 2), (Soil, 1), (Tie, 1)]
    };
    let mut left = roll * f64::from(list.iter().map(|(_, weight)| weight).sum::<u32>());
    for &(chore, weight) in list {
        left -= f64::from(weight);
        if left < 0.0 {
            return chore;
        }
    }
    list[0].0
}

/// A friend at its chore on frame `frame`: tipping a can over the roots, puffing a sprayer at the fronds, kneeling
/// to pat soil in, holding a stem to a stake, kneeling to coax a fiddlehead open, or sweeping.
fn doing(stand: Pose, chore: Chore, frame: i64, blink: bool) -> Pose {
    let face = if blink { Face::Blink } else { Face::Open };
    let at = Pose {
        chore: Some(chore),
        beat: frame,
        ..stand
    };
    match chore {
        Chore::Water => Pose { face, gy: 1, ..at },
        Chore::Mist => Pose { face, gy: -1, ..at },
        Chore::Soil => Pose {
            legs: Legs::Kneel,
            arms: if frame % 2 == 0 {
                Arms::Push
            } else {
                Arms::Rest
            },
            face,
            gy: 1,
            ..at
        },
        Chore::Tie => Pose {
            arms: if frame.rem_euclid(4) < 2 {
                Arms::Push
            } else {
                Arms::Palm
            },
            face,
            gy: -1,
            ..at
        },
        Chore::Unroll => Pose {
            legs: if frame.rem_euclid(16) < 8 {
                Legs::Kneel
            } else {
                Legs::Stand
            },
            arms: Arms::Push,
            face: if blink { Face::Blink } else { Face::Happy },
            ..at
        },
        Chore::Sweep => Pose {
            arms: Arms::Push,
            face,
            gy: 1,
            ..at
        },
    }
}

fn walking(x: i32, facing: i32, step: i64) -> Pose {
    Pose {
        x,
        facing,
        legs: if step % 2 == 0 {
            Legs::Stride
        } else {
            Legs::Stand
        },
        ..Pose::STAND
    }
}

/// Where a friend walking in from the nearer edge is at `now`, or nothing once it has reached its station. It
/// comes in whole on the frame its agent starts.
fn walk_in(slot: &Station, start: i64, now: i64, width: i32) -> Option<Pose> {
    let edge = if slot.x + W / 2 < width / 2 {
        0
    } else {
        width - W
    };
    let dir = if slot.x >= edge { 1 } else { -1 };
    let steps = i64::from((slot.x - edge).abs() + WALK_STEP - 1) / i64::from(WALK_STEP);
    let step = now.saturating_sub(start).div_euclid(CREW_MS).max(0);
    (step < steps).then(|| walking(edge + dir * WALK_STEP * step as i32, dir, step))
}

fn seed_of(id: &str) -> i32 {
    id.chars()
        .fold(0i32, |n, c| n.wrapping_mul(31).wrapping_add(c as i32))
}

/// A number from 0 up to 1 for two whole numbers and a salt: the same each time, scattered between them.
fn hash(a: i32, b: i32, salt: i32) -> f64 {
    let mut n = a
        .wrapping_mul(374761393)
        .wrapping_add(b.wrapping_mul(668265263))
        .wrapping_add(salt.wrapping_mul(982451653));
    n = (n ^ (n as u32 >> 13) as i32).wrapping_mul(1274126177);
    f64::from((n ^ (n as u32 >> 16) as i32) as u32) / 4_294_967_296.0
}

/// A friend's pose at `now`, or none once it has walked off. `width` is the pane's in dots. Under reduced motion
/// each friend holds still at its station: at a chore, with arms up when done, sitting when wilted.
fn pose_of(
    slot: &Station,
    mate: &Mate,
    now: i64,
    still: bool,
    need: Need,
    width: i32,
) -> Option<Pose> {
    let seed = seed_of(&mate.id);
    let frame = now.div_euclid(CREW_MS);
    let stand = Pose {
        x: slot.x,
        facing: slot.facing,
        ..Pose::STAND
    };
    if mate.state != State::Working {
        let done = mate.state == State::Done;
        let Some(ended) = mate.finished.filter(|_| !still) else {
            return Some(if done {
                Pose {
                    arms: Arms::Up,
                    face: Face::Happy,
                    ..stand
                }
            } else {
                Pose {
                    legs: Legs::Sit,
                    face: Face::Sleepy,
                    gy: 1,
                    ..stand
                }
            });
        };
        let from = walk_in(slot, mate.start, ended, width).map_or(slot.x, |p| p.x);
        let since = now.saturating_sub(ended);
        let moment = Pose { x: from, ..stand };
        if since < MOMENT_MS {
            return Some(match (done, since < MOMENT_MS / 2) {
                (false, _) => Pose {
                    legs: Legs::Sit,
                    face: Face::Sleepy,
                    gy: 1,
                    ..moment
                },
                (true, true) => Pose {
                    arms: Arms::Up,
                    face: Face::Happy,
                    ..moment
                },
                (true, false) => Pose {
                    arms: if frame % 2 == 0 {
                        Arms::Wave
                    } else {
                        Arms::Wag
                    },
                    face: Face::Happy,
                    ..moment
                },
            });
        }
        let face = if done { Face::Happy } else { Face::Open };
        let gy = i32::from(!done);
        if since < MOMENT_MS + BEAT_MS {
            return Some(Pose { face, gy, ..moment });
        }
        let step = (since - MOMENT_MS - BEAT_MS) / CREW_MS;
        let away = if from + W / 2 < width / 2 { -1 } else { 1 };
        let x = (i64::from(from) + i64::from(away * WALK_STEP) * (step + 1)).clamp(-10_000, 10_000)
            as i32;
        if x + W <= 0 || x >= width {
            return None;
        }
        return Some(Pose {
            face,
            gy,
            ..walking(x, away, step)
        });
    }
    let shifted = now + i64::from(seed.unsigned_abs()) % CHORE_MS;
    let roll = hash(
        seed,
        if still {
            0
        } else {
            shifted.div_euclid(CHORE_MS) as i32
        },
        4,
    );
    let chore = chore_of(need, roll);
    if still {
        return Some(doing(stand, chore, 0, false));
    }
    if let Some(coming) = walk_in(slot, mate.start, now, width) {
        return Some(coming);
    }
    let blink = now.wrapping_add(i64::from(seed)).rem_euclid(BLINK_EVERY_MS) < CREW_MS;
    if mate
        .grew
        .is_some_and(|at| (0..CHEER_MS).contains(&now.saturating_sub(at)))
    {
        let hop = (f64::from(HOPS[frame.rem_euclid(HOPS.len() as i64) as usize]) * 0.5).round();
        return Some(Pose {
            arms: Arms::Up,
            face: Face::Happy,
            hop: hop as i32,
            ..stand
        });
    }
    Some(doing(stand, chore, frame, blink))
}

/// Every shown friend's pose at `now`, in the order of its station.
pub(super) fn poses_of(
    slots: &[Station],
    mates: &[&Mate],
    now: i64,
    still: bool,
    need: Need,
    cols: usize,
) -> Vec<Option<Pose>> {
    let width = cols as i32 * 2;
    slots
        .iter()
        .zip(mates)
        .map(|(slot, mate)| pose_of(slot, mate, now, still, need, width))
        .collect()
}

// Layers, bottom first. A cell shows the dots of every layer at or above these, in the color of the topmost one.
const LAYER_FRIEND: u8 = 24;
const LAYER_TOOL: u8 = 35;
const LAYER_WATER: u8 = 36;
const LAYER_SPECK: u8 = 39;
const BITS: [[u8; 4]; 2] = [[0x01, 0x02, 0x04, 0x40], [0x08, 0x10, 0x20, 0x80]];

/// Two cell rows of braille dots, the friends' row and the one above it for a hop, with the layer of each dot.
pub(super) struct Yard {
    cols: usize,
    bits: Vec<u8>,
    top: Vec<u8>,
}
impl Yard {
    pub(super) fn new(cols: usize) -> Self {
        Self {
            cols,
            bits: vec![0; cols * 2],
            top: vec![0; cols * 2],
        }
    }

    /// A dot `x` across the pane and `y` down from the top of the friends' row, which is negative above it.
    fn put(&mut self, x: i32, y: i32, layer: u8) {
        if x < 0 || !(-4..4).contains(&y) || x as usize >= self.cols * 2 {
            return;
        }
        let at = usize::from(y >= 0) * self.cols + x as usize / 2;
        self.bits[at] |= BITS[x as usize % 2][y.rem_euclid(4) as usize];
        self.top[at] = self.top[at].max(layer);
    }

    /// Draws a friend and what its chore puts in the air.
    pub(super) fn stamp(&mut self, pose: &Pose, color: usize) {
        for (x, y) in pose.dots() {
            self.put(x, y, LAYER_FRIEND + color as u8);
        }
        pose.effects(self);
    }

    /// The braille cell and its palette slot at `row` (0 above the friends, 1 their own) and `col`, if it has dots.
    pub(super) fn cell(&self, row: usize, col: usize) -> Option<(char, usize)> {
        let at = row * self.cols + col;
        let bits = *self.bits.get(at).filter(|b| **b != 0)?;
        let ink = match self.top[at] {
            layer @ LAYER_FRIEND..=31 => CREW + usize::from(layer - LAYER_FRIEND),
            LAYER_TOOL => SECONDARY,
            LAYER_WATER => SPROUT,
            _ => DIM,
        };
        Some((char::from_u32(0x2800 + u32::from(bits))?, ink))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::garden::{
        Family,
        testing::{T0, TASKS},
    };

    const SECOND: i64 = 1000;
    const WIDTHS: [usize; 12] = [16, 20, 24, 28, 32, 40, 44, 50, 60, 72, 90, 120];
    const HEIGHTS: [usize; 11] = [5, 7, 9, 12, 16, 20, 24, 30, 40, 50, 62];

    fn mate(i: usize) -> Mate {
        Mate {
            id: format!("a{i}"),
            color: i % CREW_MAX,
            state: State::Working,
            reached: 0,
            total: 0,
            label: String::new(),
            start: T0 + i as i64 * SECOND,
            finished: None,
            grew: None,
            badge: Badge {
                family: Family::Anthropic,
                title: Some(TASKS[i % TASKS.len()].into()),
                ..Badge::default()
            },
        }
    }
    fn mates(n: usize) -> Vec<Mate> {
        (0..n).map(mate).collect()
    }
    fn colors(n: usize) -> Vec<usize> {
        (0..n).map(|i| i % CREW_MAX).collect()
    }
    /// The four dot rows of the friends' row as pictures, `#` for a dot, over the row above for a hop.
    fn art(pose: &Pose) -> Vec<String> {
        let mut yard = Yard::new(8);
        for (x, y) in pose.dots() {
            yard.put(x, y, LAYER_FRIEND);
        }
        let dot = |x: usize, y: i32| {
            let (row, dot) = (usize::from(y >= 0), y.rem_euclid(4) as usize);
            let at = row * yard.cols + x / 2;
            yard.bits[at] & BITS[x % 2][dot] != 0
        };
        (-4..4)
            .map(|y| (0..16).map(|x| if dot(x, y) { '#' } else { '.' }).collect())
            .collect()
    }
    fn at(x: i32, facing: i32) -> Pose {
        Pose {
            x,
            facing,
            ..Pose::STAND
        }
    }
    fn picture(pose: &Pose, left: usize) -> Vec<String> {
        art(pose)[4..]
            .iter()
            .map(|row| row[left..left + 5].to_string())
            .collect()
    }

    #[test]
    fn a_standing_friend_is_the_tip_gardener_dot_for_dot() {
        let mut yard = Yard::new(4);
        yard.stamp(&at(0, 1), 2);
        // DESIGN.md: two cells, four dots by four. A sprout, a round head, two eyes low and close, two feet.
        assert_eq!(yard.cell(1, 0).map(|c| c.0), Some('⢞'));
        assert_eq!(yard.cell(1, 1).map(|c| c.0), Some('⡳'));
        assert_eq!(yard.cell(1, 2), None);
        assert_eq!(yard.cell(0, 0), None);
        // In its own crew color, the one its index names.
        assert_eq!(yard.cell(1, 0).map(|c| c.1), Some(CREW + 2));
        assert_eq!(picture(&at(0, 1), 0), [".##..", "####.", "#..#.", ".##.."]);
    }

    #[test]
    fn a_friend_faces_the_way_it_stands_and_each_pose_draws_its_own_shape() {
        // A raised hand reaches past the body, up beside the sprout.
        let wave = Pose {
            arms: Arms::Wave,
            face: Face::Happy,
            ..at(2, 1)
        };
        assert_eq!(picture(&wave, 2), [".##.#", "#####", "#..#.", ".##.."]);
        // Facing the other way mirrors it about its own body.
        let waved = |facing| {
            let mut dots = Pose { facing, ..wave }.dots();
            dots.sort_unstable();
            dots
        };
        let mut mirrored: Vec<(i32, i32)> = waved(1).into_iter().map(|(x, y)| (7 - x, y)).collect();
        mirrored.sort_unstable();
        assert_eq!(mirrored, waved(-1));
        // Arms up make a crown of four dots, closed eyes fill the head, a sitting friend is a dot lower.
        let up = Pose {
            arms: Arms::Up,
            face: Face::Happy,
            ..at(0, 1)
        };
        assert_eq!(picture(&up, 0)[0], "####.");
        let blink = Pose {
            face: Face::Blink,
            ..at(0, 1)
        };
        assert_eq!(picture(&blink, 0), [".##..", "####.", "####.", ".##.."]);
        let sit = Pose {
            legs: Legs::Sit,
            face: Face::Sleepy,
            ..at(0, 1)
        };
        assert_eq!(picture(&sit, 0), [".....", ".##..", "####.", "####."]);
        // Looking down puts the eyes where the feet are, so a friend at a chore keeps its head bowed.
        let bowed = Pose { gy: 1, ..at(0, 1) };
        assert_eq!(picture(&bowed, 0), [".##..", "####.", "####.", "....."]);
        let kneel = Pose {
            legs: Legs::Kneel,
            ..at(0, 1)
        };
        assert_eq!(picture(&kneel, 0)[3], "#..#.");
        // A hop lifts it into the row above, and nothing leaves the two rows it has.
        let hop = Pose { hop: 2, ..at(0, 1) };
        let rows = art(&hop);
        assert_eq!(rows[..4].iter().filter(|r| r.contains('#')).count(), 2);
        assert!(rows[2][..4].contains('#'));
    }

    #[test]
    fn friends_draw_only_the_dots_that_land_in_the_two_rows_they_have() {
        for facing in [-1, 1] {
            for x in [-8, -3, 0, 5, 9, 12, 14, 20] {
                for arms in [
                    Arms::Rest,
                    Arms::Up,
                    Arms::Palm,
                    Arms::Push,
                    Arms::Wave,
                    Arms::Wag,
                ] {
                    for legs in [Legs::Stand, Legs::Stride, Legs::Sit, Legs::Kneel] {
                        let pose = Pose {
                            arms,
                            legs,
                            hop: 2,
                            ..at(x, facing)
                        };
                        let mut yard = Yard::new(8);
                        yard.stamp(&pose, 7);
                        let inside = pose
                            .dots()
                            .into_iter()
                            .filter(|&(x, y)| (0..16).contains(&x) && (-4..4).contains(&y))
                            .count();
                        let drawn: u32 = yard.bits.iter().map(|b| b.count_ones()).sum();
                        assert_eq!(drawn as usize, inside, "{pose:?}");
                        assert_eq!(yard.bits.len(), 16);
                    }
                }
            }
        }
    }

    #[test]
    fn stations_stand_apart_inside_the_pane_nearest_the_crown_first() {
        for cols in 16..140 {
            for (size, wide) in crate::garden::scene::SIZES.iter().map(|s| s.0).enumerate() {
                if wide > cols {
                    continue;
                }
                let crown = crown(cols, size);
                let found = stations(cols, crown);
                assert!(found.len() <= CREW_MAX);
                let width = cols as i32 * 2;
                for s in &found {
                    assert!(
                        s.x % 2 == 0 && s.x >= 2 && s.x + W <= width - 2,
                        "{cols}: {s:?}"
                    );
                    assert_eq!(s.facing, if s.x + W / 2 <= crown { 1 } else { -1 });
                }
                for (i, a) in found.iter().enumerate() {
                    for b in &found[i + 1..] {
                        assert!((a.x - b.x).abs() >= W + GAP, "{cols}: {a:?} {b:?}");
                    }
                }
                // Out from the crown a side at a time, and the spot right in front of it only last.
                let away: Vec<i32> = found.iter().map(|s| (s.x + W / 2 - crown).abs()).collect();
                let front = away.iter().position(|d| *d <= 1);
                assert!(
                    front.is_none_or(|at| at == away.len() - 1),
                    "{cols}: {away:?}"
                );
                assert!(
                    away.windows(2).all(|w| w[1] <= 1 || w[0] <= w[1] + 2),
                    "{cols}: {away:?}"
                );
            }
        }
        // Sixteen cells hold four, and a wide pane holds all eight.
        assert_eq!(stations(16, crown(16, 0)).len(), 4);
        assert_eq!(stations(120, crown(120, 3)).len(), 8);
        assert_eq!(stations(2, 0).len(), 0);
    }

    #[test]
    fn the_crew_plan_fits_every_pane_size_with_a_station_for_each_friend_it_shows() {
        for cols in WIDTHS {
            for rows in HEIGHTS {
                for n in [1, 3, 8, 12] {
                    let want = colors(n);
                    let plan = plan(cols, rows, &want);
                    assert_eq!(plan.slots.len() + plan.more, n, "{cols}x{rows} {n}");
                    assert!(plan.slots.len() <= CREW_MAX.min(n));
                    let fits = (cols.saturating_sub(2) / ENTRY_MIN).max(1);
                    assert!(plan.per_row >= 1 && plan.per_row <= fits);
                    if plan.slots.is_empty() {
                        assert_eq!(plan.legend, 0);
                        assert_eq!(plan.more, n);
                        continue;
                    }
                    // The tracks take two rows a line of friends, the scene the rest, and each friend a station.
                    assert_eq!(plan.legend, plan.slots.len().div_ceil(plan.per_row) * 2);
                    let size = plan.main.unwrap();
                    assert!(rows - plan.legend >= 7 && cols >= 16);
                    assert!(crate::garden::scene::SIZES[size].0 <= cols);
                    let mut spots: Vec<i32> = plan.slots.iter().map(|s| s.x).collect();
                    spots.sort_unstable();
                    spots.dedup();
                    assert_eq!(
                        spots.len(),
                        plan.slots.len(),
                        "{cols}x{rows}: friends share a station"
                    );
                    // The share a line gives a friend is never under what a track needs.
                    assert!((cols - 2) / plan.per_row >= ENTRY_MIN.min(cols - 2));
                    // Under a quarter of the body for tracks, unless one friend's own two rows are more.
                    assert!(
                        plan.legend <= (rows / 4).max(2) || plan.per_row == fits,
                        "{cols}x{rows} {n}"
                    );
                }
            }
        }
        // Too small for any friend, the garden stands alone with the count, and smaller still it is only the count.
        let tiny = plan(15, 30, &colors(2));
        assert_eq!((tiny.main, tiny.more, tiny.legend), (None, 2, 0));
        let short = plan(40, 8, &colors(3));
        assert_eq!(
            (short.slots.len(), short.more, short.main.is_some()),
            (0, 3, true)
        );
    }

    #[test]
    fn a_friend_keeps_its_station_while_others_come_and_go_in_a_pane_of_the_same_size() {
        let mut checked = 0;
        for cols in WIDTHS {
            for rows in HEIGHTS {
                for n in [2, 3, 5, 8] {
                    let all = plan(cols, rows, &colors(n));
                    let fewer = plan(cols, rows, &colors(n)[1..]);
                    if all.slots.len() != n || fewer.main != all.main {
                        continue;
                    }
                    for (i, slot) in fewer.slots.iter().enumerate() {
                        assert_eq!(*slot, all.slots[i + 1]);
                    }
                    checked += fewer.slots.len();
                }
            }
        }
        assert!(checked > 20, "{checked}");
    }

    #[test]
    fn each_friend_takes_the_first_color_nobody_holds_and_keeps_it_for_its_run() {
        let mut held = BTreeMap::new();
        let mut cards = mates(3);
        for card in &mut cards {
            card.color = 0;
        }
        assign(&mut held, "r", &mut cards);
        assert_eq!(cards.iter().map(|c| c.color).collect::<Vec<_>>(), [0, 1, 2]);
        // The first one finishes and is gone, a new one comes: it takes the color nobody holds, the others stay.
        let mut later = vec![mate(1), mate(2), mate(3)];
        assign(&mut held, "r", &mut later);
        assert_eq!(later.iter().map(|c| c.color).collect::<Vec<_>>(), [1, 2, 0]);
        // The same friend in another run is another friend.
        let mut other = vec![mate(1)];
        assign(&mut held, "other", &mut other);
        assert_eq!(other[0].color, 0);
        // Nine friends share eight colors, never two of the first eight alike.
        let mut crowd = mates(9);
        assign(&mut BTreeMap::new(), "r", &mut crowd);
        let mut first: Vec<usize> = crowd[..8].iter().map(|c| c.color).collect();
        first.sort_unstable();
        assert_eq!(first, (0..8).collect::<Vec<_>>());
        assert!(crowd[8].color < CREW_MAX);
        // A held color that is out of range or already taken is given up.
        let mut clash = vec![mate(0), mate(1)];
        let mut stale = BTreeMap::from([
            (("r".to_string(), "a0".to_string()), 99),
            (("r".to_string(), "a1".to_string()), 4),
        ]);
        assign(&mut stale, "r", &mut clash);
        assert_eq!((clash[0].color, clash[1].color), (0, 4));
        assert_eq!(stale[&("r".to_string(), "a0".to_string())], 0);
    }

    #[test]
    fn finished_friends_leave_together_once_nobody_is_mid_goodbye() {
        let hold = leave_ms(44);
        assert_eq!(hold, MOMENT_MS + BEAT_MS + 27 * CREW_MS);
        let mut cards = mates(3);
        cards[0].state = State::Done;
        cards[0].finished = Some(T0);
        cards[1].state = State::Failed;
        cards[1].finished = Some(T0 + hold - 1);
        // The second finished before the first one left, so they go as one, at the later time.
        let leaves = leave_times(&cards, 44);
        assert_eq!(leaves[0], T0 + hold - 1 + hold);
        assert_eq!(leaves[1], T0 + hold - 1 + hold);
        assert_eq!(leaves[2], i64::MAX);
        // One that finished after the first had left goes on its own.
        cards[1].finished = Some(T0 + hold);
        let leaves = leave_times(&cards, 44);
        assert_eq!(leaves[0], T0 + hold);
        assert_eq!(leaves[1], T0 + 2 * hold);
        // A wider pane takes longer to walk off.
        assert!(leave_ms(120) > leave_ms(44));
    }

    #[test]
    fn what_a_member_shows_follows_its_state_and_its_words_are_cleaned() {
        use crate::garden::Member;
        let member = Member {
            title: Some("Read\u{1b}[31m the\n\tcode\u{202e}".into()),
            role: Some("  ".into()),
            model: Some("gpt-6.3-astra".into()),
            effort: Some(String::new()),
            started: Some(T0),
            progress: Some((1, 3)),
            label: "Make\u{7} it".into(),
            family: Family::OpenAi,
            full: true,
            ..Member::default()
        };
        let one = Mate::of("w1", &member).unwrap();
        assert_eq!(one.badge.title.as_deref(), Some("Read [31m the code"));
        assert_eq!(
            (one.badge.role.as_deref(), one.badge.effort.as_deref()),
            (None, None)
        );
        assert_eq!(one.label, "Make it");
        assert_eq!((one.reached, one.total, one.state), (1, 3, State::Working));
        assert!(one.badge.full && one.badge.family == Family::OpenAi);
        // Not started, not shown. Done has reached everything and says frond, failed keeps its place and says wilted.
        assert!(Mate::of("w1", &Member::default()).is_none());
        let done = Mate::of(
            "w1",
            &Member {
                end: Some(T0 + 5),
                ..member_like(&member)
            },
        )
        .unwrap();
        assert_eq!(
            (done.reached, done.total, done.label.as_str(), done.state),
            (3, 3, "frond", State::Done)
        );
        let failed = Mate::of(
            "w1",
            &Member {
                end: Some(T0 + 5),
                failed: true,
                ..member_like(&member)
            },
        )
        .unwrap();
        assert_eq!(
            (failed.reached, failed.label.as_str(), failed.state),
            (1, "wilted", State::Failed)
        );
        // With every milestone reached and the agent still at it there is no next one to name.
        let last = Mate::of(
            "w1",
            &Member {
                progress: Some((3, 3)),
                ..member_like(&member)
            },
        )
        .unwrap();
        assert_eq!(last.label, "");
    }
    fn member_like(m: &crate::garden::Member) -> crate::garden::Member {
        crate::garden::Member {
            title: m.title.clone(),
            started: m.started,
            progress: m.progress,
            label: m.label.clone(),
            ..crate::garden::Member::default()
        }
    }

    fn slot_of(cols: usize, n: usize) -> (Station, Vec<Mate>) {
        let p = plan(cols, 40, &colors(n));
        (p.slots[0], mates(n))
    }
    fn first_pose(slot: &Station, m: &Mate, now: i64, still: bool, cols: usize) -> Option<Pose> {
        poses_of(&[*slot], &[m], now, still, Need::default(), cols)[0]
    }

    #[test]
    fn a_friend_walks_in_whole_from_the_nearer_edge_then_works_at_its_station() {
        for cols in [44, 60, 120] {
            let (slot, friends) = slot_of(cols, 3);
            let width = cols as i32 * 2;
            let m = &friends[0];
            let first = first_pose(&slot, m, m.start, false, cols).unwrap();
            assert!(first.x == 0 || first.x == width - W, "{cols}: {}", first.x);
            assert_eq!(first.legs, Legs::Stride);
            // Two dots a frame, toward the station, feet alternating.
            let second = first_pose(&slot, m, m.start + CREW_MS, false, cols).unwrap();
            assert_eq!((second.x - first.x).abs(), WALK_STEP);
            assert_eq!(second.legs, Legs::Stand);
            let toward = (slot.x - first.x).signum();
            assert_eq!((second.x - first.x).signum(), toward);
            // Once there it stays, at a chore, and never idles.
            for t in (0..40).map(|k| m.start + 60 * SECOND + k * 7 * SECOND) {
                let pose = first_pose(&slot, m, t, false, cols).unwrap();
                assert_eq!(pose.x, slot.x);
                assert!(pose.chore.is_some());
            }
        }
    }

    #[test]
    fn a_milestone_is_a_beat_the_friend_hops_with_arms_up_then_settles() {
        let (slot, mut friends) = slot_of(44, 1);
        let grew = T0 + 5 * 60 * SECOND;
        friends[0].grew = Some(grew);
        let hops: Vec<Pose> = (0..10)
            .map(|k| first_pose(&slot, &friends[0], grew + k * CREW_MS, false, 44).unwrap())
            .collect();
        assert!(
            hops.iter()
                .all(|p| p.arms == Arms::Up && p.face == Face::Happy)
        );
        assert!(hops.iter().map(|p| p.hop).max().unwrap() >= 2);
        assert_eq!(hops.iter().map(|p| p.hop).min(), Some(0));
        let after = first_pose(&slot, &friends[0], grew + 10 * SECOND, false, 44).unwrap();
        assert_eq!(after.hop, 0);
        assert!(after.chore.is_some());
        // Under reduced motion nothing hops.
        let still = first_pose(&slot, &friends[0], grew + CREW_MS, true, 44).unwrap();
        assert_eq!(still.hop, 0);
    }

    #[test]
    fn a_finished_friend_waves_stands_a_beat_then_walks_off_and_is_gone() {
        let (slot, mut friends) = slot_of(44, 1);
        let end = T0 + 2 * 60 * SECOND;
        friends[0].state = State::Done;
        friends[0].finished = Some(end);
        let at = |ms: i64| first_pose(&slot, &friends[0], end + ms, false, 44);
        assert_eq!(at(0).unwrap().arms, Arms::Up);
        assert!([Arms::Wave, Arms::Wag].contains(&at(1500).unwrap().arms));
        assert_eq!(at(3000).unwrap().legs, Legs::Stand);
        assert_eq!(at(3000).unwrap().face, Face::Happy);
        let off = at(5000).unwrap();
        assert_eq!(off.legs, Legs::Stride);
        assert_ne!(off.x, slot.x);
        assert!(at(leave_ms(44)).is_none());
        // It walks the way of the nearer edge, a step at a time.
        let a = at(MOMENT_MS + BEAT_MS).unwrap().x;
        let b = at(MOMENT_MS + BEAT_MS + 2 * CREW_MS).unwrap().x;
        assert_eq!((b - a).abs(), 2 * WALK_STEP);
    }

    #[test]
    fn a_wilted_friend_sits_quietly_never_waving_then_walks_off() {
        let (slot, mut friends) = slot_of(44, 1);
        let end = T0 + 60 * SECOND;
        friends[0].state = State::Failed;
        friends[0].finished = Some(end);
        let poses: Vec<Pose> = (0..30)
            .map(|k| first_pose(&slot, &friends[0], end + k * CREW_MS, false, 44))
            .map_while(|p| p)
            .collect();
        assert!(
            poses[..8]
                .iter()
                .all(|p| p.legs == Legs::Sit && p.arms == Arms::Rest)
        );
        assert!(
            poses
                .iter()
                .all(|p| !matches!(p.arms, Arms::Wave | Arms::Up | Arms::Wag))
        );
        assert!(poses.iter().all(|p| p.face != Face::Happy));
        assert_eq!(
            first_pose(&slot, &friends[0], end + 5 * SECOND, false, 44)
                .unwrap()
                .legs,
            Legs::Stride
        );
    }

    #[test]
    fn under_reduced_motion_every_friend_holds_still_at_its_station() {
        let friends = mates(8);
        let want = colors(8);
        let p = plan(44, 40, &want);
        let refs: Vec<&Mate> = friends.iter().collect();
        let once = poses_of(&p.slots, &refs, T0, true, Need::default(), 44);
        for t in [0, 3 * SECOND, 60 * SECOND, 7 * 60 * SECOND] {
            let later = poses_of(&p.slots, &refs, T0 + t, true, Need::default(), 44);
            assert_eq!(later, once);
            for (pose, slot) in later.iter().zip(&p.slots) {
                let pose = pose.unwrap();
                assert_eq!((pose.x, pose.hop), (slot.x, 0));
                assert!(pose.chore.is_some());
            }
        }
        // A finished friend keeps its arms up, a wilted one sits, and neither goes anywhere.
        let mut done = mate(0);
        done.state = State::Done;
        done.finished = Some(T0);
        let mut sad = mate(1);
        sad.state = State::Failed;
        sad.finished = Some(T0);
        let (a, b) = (
            first_pose(&p.slots[0], &done, T0 + 99 * SECOND, true, 44).unwrap(),
            first_pose(&p.slots[1], &sad, T0 + 99 * SECOND, true, 44).unwrap(),
        );
        assert_eq!((a.arms, a.x), (Arms::Up, p.slots[0].x));
        assert_eq!((b.legs, b.x), (Legs::Sit, p.slots[1].x));
    }

    #[test]
    fn chores_are_work_matched_to_the_fern() {
        let seen = |need: Need| {
            let mut all = std::collections::BTreeSet::new();
            for k in 0..400 {
                all.insert(format!("{:?}", chore_of(need, f64::from(k) / 400.0)));
            }
            all
        };
        let growing = seen(Need::default());
        for chore in ["Water", "Mist", "Unroll", "Soil", "Tie"] {
            assert!(growing.contains(chore), "{chore}");
        }
        assert!(!growing.contains("Sweep"));
        let wilting = seen(Need {
            wilting: true,
            ..Need::default()
        });
        assert!(
            wilting.contains("Water") && wilting.contains("Tie") && !wilting.contains("Unroll")
        );
        assert_eq!(
            seen(Need {
                pruning: true,
                wilting: true,
                ..Need::default()
            })
            .len(),
            1
        );
        let young = seen(Need {
            young: true,
            ..Need::default()
        });
        assert!(young.contains("Soil") && !young.contains("Tie"));
        // Every friend gets work picked by its own seed, and the day's rolls spread over the whole range.
        let rolls: Vec<f64> = (0..2000).map(|k| hash(seed_of("a0"), k, 4)).collect();
        assert!(rolls.iter().all(|r| (0.0..1.0).contains(r)));
        assert!(rolls.iter().any(|r| *r < 0.1) && rolls.iter().any(|r| *r > 0.9));
        assert_ne!(seed_of("a0"), seed_of("a1"));
        assert_eq!(hash(1, 2, 3), hash(1, 2, 3));
    }

    #[test]
    fn what_a_chore_puts_in_the_air_is_where_the_friend_is_working() {
        let at_chore = |chore: Chore, beat: i64, arms: Arms, facing: i32| {
            let mut yard = Yard::new(10);
            let pose = Pose {
                chore: Some(chore),
                beat,
                arms,
                ..at(6, facing)
            };
            let mut plain = Yard::new(10);
            plain.stamp(
                &Pose {
                    chore: None,
                    ..pose
                },
                0,
            );
            yard.stamp(&pose, 0);
            (0..2)
                .flat_map(|r| (0..10).map(move |c| (r, c)))
                .filter(|&(r, c)| yard.cell(r, c) != plain.cell(r, c))
                .map(|(r, c)| {
                    let (glyph, ink) = yard.cell(r, c).unwrap();
                    (r, c, glyph, ink)
                })
                .collect::<Vec<_>>()
        };
        // Mist drifts ahead of the sprayer in the water's own color, and moves with the frames.
        let mist = at_chore(Chore::Mist, 0, Arms::Rest, 1);
        assert!(!mist.is_empty() && mist.iter().all(|&(_, c, _, ink)| c >= 5 && ink == SPROUT));
        assert_ne!(mist, at_chore(Chore::Mist, 1, Arms::Rest, 1));
        let behind = at_chore(Chore::Mist, 0, Arms::Rest, -1);
        assert!(!behind.is_empty() && behind.iter().all(|&(_, c, _, _)| c <= 2));
        // Soil jumps on every other beat, dim, and a stake stands by a stem tied to it.
        let soil = at_chore(Chore::Soil, 0, Arms::Push, 1);
        assert!(!soil.is_empty() && soil.iter().all(|&(_, _, _, ink)| ink == DIM));
        assert!(at_chore(Chore::Soil, 1, Arms::Push, 1).is_empty());
        let stake = at_chore(Chore::Tie, 0, Arms::Push, 1);
        assert!(!stake.is_empty() && stake.iter().all(|&(_, _, _, ink)| ink == SECONDARY));
        // Watering and unrolling leave the air as it was.
        assert!(at_chore(Chore::Water, 3, Arms::Rest, 1).is_empty());
        assert!(at_chore(Chore::Unroll, 3, Arms::Push, 1).is_empty());
    }

    #[test]
    fn segments_are_unbroken_lines_of_dots() {
        assert_eq!(segment((3, 1), (3, 1)), [(3, 1)]);
        assert_eq!(segment((3, 1), (4, -1)), [(3, 1), (4, 0), (4, -1)]);
        assert_eq!(segment((0, 1), (0, -1)), [(0, 1), (0, 0), (0, -1)]);
        assert_eq!(segment((0, 0), (3, 3)).len(), 4);
    }
}
