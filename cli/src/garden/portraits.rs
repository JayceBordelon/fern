//! Portraits of the specialists, drawn in colored braille at any size.
//!
//! A portrait is a friend's own little gardener at work with the tool of its trade. Every shape is described in
//! design units on a 20 by 20 box and sampled onto the dots of whatever cells the caller has, so one description
//! serves 10 by 5 cells and 23 by 11 alike. The body, its mood and its pose animation are shared. Each specialist
//! adds a hat and a prop that has its own action in every pose.
use super::{DIM, EMBER, FROND, MOSS, SECONDARY, SPROUT};
use std::f32::consts::{FRAC_PI_2, PI, TAU};

/// What a specialist is doing. `draw` is given the 160 ms ticks since it began.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Pose {
    Working,
    Waiting,
    Done,
    Failed,
}

/// Done and failed settle at this tick. Tick 0 is already their rest, so a still frame reads the same as a settled one.
const SETTLE: usize = 6;
/// The design box is this many units high. A unit is as many dots as the canvas allows.
const BOX: f32 = 20.0;
/// How far left of the canvas center the gardener stands, which leaves the right for the prop.
const AXIS: f32 = -3.2;

/// What a dot is painted with. The tone of each is looked up when the cells are made.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Ink {
    Body = 1,
    Sprout,
    Frond,
    Moss,
    Tool,
    Dim,
    Ember,
}
/// What each ink counts for when dots of several inks share a cell, which takes the color of its heaviest.
const WEIGHT: [u32; 7] = [10, 14, 10, 4, 12, 7, 16];
const B: u8 = Ink::Body as u8;
const S: u8 = Ink::Sprout as u8;
const F: u8 = Ink::Frond as u8;
const M: u8 = Ink::Moss as u8;
const T: u8 = Ink::Tool as u8;
const D: u8 = Ink::Dim as u8;
const E: u8 = Ink::Ember as u8;
/// Erase.
const X: u8 = 0;

/// The braille bit of each dot, by row then column.
const BITS: [[u32; 2]; 4] = [[0x01, 0x08], [0x02, 0x10], [0x04, 0x20], [0x40, 0x80]];

struct Canvas {
    w: i32,
    h: i32,
    dots: Vec<u8>,
}
impl Canvas {
    fn new(w: i32, h: i32) -> Self {
        Self {
            w,
            h,
            dots: vec![0; (w.max(0) * h.max(0)) as usize],
        }
    }
    fn put(&mut self, x: i32, y: i32, v: u8) {
        if x >= 0 && y >= 0 && x < self.w && y < self.h {
            self.dots[(y * self.w + x) as usize] = v;
        }
    }
    fn at(&self, x: i32, y: i32) -> u8 {
        if x >= 0 && y >= 0 && x < self.w && y < self.h {
            self.dots[(y * self.w + x) as usize]
        } else {
            0
        }
    }
    /// The cells: a braille glyph of every dot in a cell, in the tone of the heaviest ink there, and a space where
    /// nothing is drawn.
    fn cells(&self, cols: usize, rows: usize, tones: [usize; 7]) -> Vec<Vec<(usize, char)>> {
        (0..rows)
            .map(|row| {
                (0..cols)
                    .map(|col| {
                        let (mut bits, mut score) = (0, [0; 7]);
                        for (dy, line) in BITS.iter().enumerate() {
                            for (dx, bit) in line.iter().enumerate() {
                                let v = self.at((col * 2 + dx) as i32, (row * 4 + dy) as i32);
                                if v > 0 {
                                    bits |= bit;
                                    score[usize::from(v) - 1] += WEIGHT[usize::from(v) - 1];
                                }
                            }
                        }
                        let ink = (0..7).rev().max_by_key(|&i| score[i]).unwrap_or(0);
                        match char::from_u32(0x2800 + bits) {
                            Some(glyph) if bits > 0 => (tones[ink], glyph),
                            _ => (tones[0], ' '),
                        }
                    })
                    .collect()
            })
            .collect()
    }
}

/// A fill pattern. Shading is dither, so one tone gives a shape a lit side and a shadowed one.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Pat {
    Solid,
    Dense,
    Half,
    Sparse,
}
impl Pat {
    fn on(self, x: i32, y: i32) -> bool {
        match self {
            Pat::Solid => true,
            Pat::Dense => x & 1 == 0 || y & 1 == 0,
            Pat::Half => (x + y) & 1 == 0,
            Pat::Sparse => x & 1 == 0 && y & 1 == 0,
        }
    }
}

/// Design units to dots: where the origin lands, the turn, and how many dots a unit is.
#[derive(Clone, Copy)]
struct Xf {
    x: f32,
    y: f32,
    cos: f32,
    sin: f32,
    zoom: f32,
}
impl Xf {
    fn out(self, x: f32, y: f32) -> (f32, f32) {
        (
            self.x + self.zoom * (self.cos * x - self.sin * y),
            self.y + self.zoom * (self.sin * x + self.cos * y),
        )
    }
    fn back(self, x: f32, y: f32) -> (f32, f32) {
        let (dx, dy) = ((x - self.x) / self.zoom, (y - self.y) / self.zoom);
        (self.cos * dx + self.sin * dy, self.cos * dy - self.sin * dx)
    }
}

/// A pen draws shapes given in its own units onto the canvas. A turn is clockwise, in radians.
struct Pen<'a> {
    cv: &'a mut Canvas,
    xf: Xf,
    pat: Pat,
    /// The dot patterns are laid from, so a shape keeps its dither as the body moves.
    home: (i32, i32),
}
impl Pen<'_> {
    fn sub(&mut self, x: f32, y: f32, turn: f32) -> Pen<'_> {
        let (ox, oy) = self.xf.out(x, y);
        let (c, s) = (turn.cos(), turn.sin());
        let xf = Xf {
            x: ox,
            y: oy,
            cos: self.xf.cos * c - self.xf.sin * s,
            sin: self.xf.sin * c + self.xf.cos * s,
            zoom: self.xf.zoom,
        };
        Pen {
            cv: self.cv,
            xf,
            pat: self.pat,
            home: self.home,
        }
    }
    /// This pen with a pattern, for the shapes drawn through it.
    fn shaded(&mut self, pat: Pat) -> Pen<'_> {
        let mut pen = self.sub(0.0, 0.0, 0.0);
        pen.pat = pat;
        pen
    }
    /// Units for a given number of dots, for strokes that stay as fine at any size.
    fn px(&self, dots: f32) -> f32 {
        dots / self.xf.zoom
    }
    fn fill(&mut self, area: (f32, f32, f32, f32), v: u8, inside: impl Fn(f32, f32) -> bool) {
        let (x0, y0, x1, y1) = area;
        let (mut left, mut top, mut right, mut bottom) = (f32::MAX, f32::MAX, f32::MIN, f32::MIN);
        for (x, y) in [(x0, y0), (x1, y0), (x0, y1), (x1, y1)] {
            let (x, y) = self.xf.out(x, y);
            (left, top, right, bottom) = (left.min(x), top.min(y), right.max(x), bottom.max(y));
        }
        let (left, top) = ((left.floor() as i32).max(0), (top.floor() as i32).max(0));
        let (right, bottom) = (
            (right.ceil() as i32).min(self.cv.w),
            (bottom.ceil() as i32).min(self.cv.h),
        );
        for j in top..bottom {
            for i in left..right {
                let (lx, ly) = self.xf.back(i as f32 + 0.5, j as f32 + 0.5);
                if inside(lx, ly) && self.pat.on(i - self.home.0, j - self.home.1) {
                    self.cv.put(i, j, v);
                }
            }
        }
    }
    fn oval(&mut self, x: f32, y: f32, rx: f32, ry: f32, v: u8) {
        self.fill((x - rx, y - ry, x + rx, y + ry), v, move |lx, ly| {
            let (a, b) = ((lx - x) / rx, (ly - y) / ry);
            a * a + b * b <= 1.0
        });
    }
    fn disc(&mut self, x: f32, y: f32, r: f32, v: u8) {
        self.oval(x, y, r, r, v);
    }
    fn rect(&mut self, x0: f32, y0: f32, x1: f32, y1: f32, v: u8) {
        self.fill((x0, y0, x1, y1), v, move |lx, ly| {
            lx >= x0 && lx <= x1 && ly >= y0 && ly <= y1
        });
    }
    /// A block given in whole dots from this pen's origin, which sits on a dot.
    fn blk(&mut self, x0: i32, y0: i32, x1: i32, y1: i32, v: u8) {
        let k = self.xf.zoom;
        self.rect(
            x0 as f32 / k,
            y0 as f32 / k,
            x1 as f32 / k,
            y1 as f32 / k,
            v,
        );
    }
    /// A stroke with round ends, at least a dot across.
    fn line(&mut self, x0: f32, y0: f32, x1: f32, y1: f32, t: f32, v: u8) {
        let r = (t / 2.0).max(0.55 / self.xf.zoom);
        let (dx, dy) = (x1 - x0, y1 - y0);
        let len = dx * dx + dy * dy;
        let area = (
            x0.min(x1) - r,
            y0.min(y1) - r,
            x0.max(x1) + r,
            y0.max(y1) + r,
        );
        self.fill(area, v, move |lx, ly| {
            let u = if len > 0.0 {
                (((lx - x0) * dx + (ly - y0) * dy) / len).clamp(0.0, 1.0)
            } else {
                0.0
            };
            let (ex, ey) = (x0 + u * dx - lx, y0 + u * dy - ly);
            ex * ex + ey * ey <= r * r
        });
    }
    /// A ring, or the part of one between two angles measured clockwise from the right.
    fn arc(&mut self, x: f32, y: f32, r: f32, t: f32, span: (f32, f32), v: u8) {
        let h = (t / 2.0).max(0.55 / self.xf.zoom);
        let (from, width) = (span.0, span.1 - span.0);
        self.fill(
            (x - r - h, y - r - h, x + r + h, y + r + h),
            v,
            move |lx, ly| {
                let (a, b) = (lx - x, ly - y);
                if ((a * a + b * b).sqrt() - r).abs() > h {
                    return false;
                }
                width >= TAU || (b.atan2(a) - from).rem_euclid(TAU) <= width
            },
        );
    }
    fn ring(&mut self, x: f32, y: f32, r: f32, t: f32, v: u8) {
        self.arc(x, y, r, t, (0.0, TAU), v);
    }
    fn poly(&mut self, pts: &[(f32, f32)], v: u8) {
        let (mut x0, mut y0, mut x1, mut y1) = (f32::MAX, f32::MAX, f32::MIN, f32::MIN);
        for &(x, y) in pts {
            (x0, y0, x1, y1) = (x0.min(x), y0.min(y), x1.max(x), y1.max(y));
        }
        self.fill((x0, y0, x1, y1), v, move |lx, ly| {
            let (mut inside, mut j) = (false, pts.len() - 1);
            for i in 0..pts.len() {
                let ((xi, yi), (xj, yj)) = (pts[i], pts[j]);
                if (yi > ly) != (yj > ly) && lx < (xj - xi) * (ly - yi) / (yj - yi) + xi {
                    inside = !inside;
                }
                j = i;
            }
            inside
        });
    }
    /// The one dot a point falls in.
    fn dot(&mut self, x: f32, y: f32, v: u8) {
        let (px, py) = self.xf.out(x, y);
        self.cv.put(px.floor() as i32, py.floor() as i32, v);
    }
    /// A small picture, one `#` a dot, its top left at a point, each dot `zoom` dots across.
    fn bits(&mut self, x: f32, y: f32, art: &[&str], zoom: i32, v: u8) {
        let (px, py) = self.xf.out(x, y);
        let (px, py) = (px.round() as i32, py.round() as i32);
        for (j, row) in art.iter().enumerate() {
            for (i, ch) in row.chars().enumerate() {
                if ch == '#' {
                    for (a, b) in (0..zoom).flat_map(|a| (0..zoom).map(move |b| (a, b))) {
                        self.cv
                            .put(px + i as i32 * zoom + a, py + j as i32 * zoom + b, v);
                    }
                }
            }
        }
    }
}

/// Draws one portrait: `height` rows of `width` cells, each a tone from the palette and a braille glyph, or a space
/// where nothing is drawn. `color` is the specialist's own tone and every other tone is a fixed one of Fern's.
pub(super) fn draw(
    specialist: &str,
    pose: Pose,
    frame: usize,
    width: usize,
    height: usize,
    color: usize,
) -> Vec<Vec<(usize, char)>> {
    let mut cv = Canvas::new(width as i32 * 2, height as i32 * 4);
    let tones = [color, SPROUT, FROND, MOSS, SECONDARY, DIM, EMBER];
    if width > 0 && height > 0 {
        scene(&mut cv, specialist, pose, frame);
    }
    cv.cells(width, height, tones)
}

/// What every drawing step needs to know about the moment and the canvas.
struct Ctx {
    pose: Pose,
    /// Ticks since the pose began. Done and failed hold their rest from the settle tick on.
    t: usize,
    /// Dots to a unit, and the size class that follows from it: 0 tiny, 1 middling, 2 large.
    k: f32,
    tier: u8,
    /// Units from the gardener's axis to the right and the left edge of the canvas.
    right: f32,
    left: f32,
    /// Where the body stands off its resting place, in units.
    off: (f32, f32),
}
impl Ctx {
    fn pick<V>(&self, work: V, wait: V, done: V, fail: V) -> V {
        match self.pose {
            Pose::Working => work,
            Pose::Waiting => wait,
            Pose::Done => done,
            Pose::Failed => fail,
        }
    }
    /// Whole dots, as units.
    fn dots(&self, n: i32) -> f32 {
        n as f32 / self.k
    }
    /// Where the top of the mound stands, `x` units from the axis.
    fn ground(&self, x: f32) -> f32 {
        let (mid, half) = self.mound();
        21.2 - 3.6 * (1.0 - ((x - mid) / half).powi(2)).max(0.0).sqrt()
    }
    fn mound(&self) -> (f32, f32) {
        (
            (self.right - self.left) / 2.0,
            (self.right + self.left) / 2.0 - 0.3,
        )
    }
    /// A smooth swing from -1 to 1 once every `period` ticks, which is at 0 on the first.
    fn wave(&self, period: usize) -> f32 {
        (TAU * (self.t % period) as f32 / period as f32).sin()
    }
}

fn scene(cv: &mut Canvas, kind: &str, pose: Pose, frame: usize) {
    let k = (cv.w.min(cv.h) as f32 / BOX).max(0.3);
    let tier = if k >= 1.8 {
        2
    } else if k >= 1.2 {
        1
    } else {
        0
    };
    let t = match pose {
        Pose::Done | Pose::Failed if frame >= SETTLE => 0,
        _ => frame,
    };
    // The gardener's axis is on a cell edge and the box stands on the canvas floor, so whole-dot features line up.
    let x = ((cv.w as f32 / 2.0 + AXIS * k) / 2.0).round() * 2.0;
    let y = (cv.h as f32 - BOX * k).round();
    let mut c = Ctx {
        pose,
        t,
        k,
        tier,
        right: (cv.w as f32 - x) / k,
        left: x / k,
        off: (0.0, 0.0),
    };
    let rig = Rig::of(&c);
    c.off = (c.dots(rig.dx), c.dots(rig.dy));
    let mut ground = Pen {
        cv,
        xf: Xf {
            x,
            y,
            cos: 1.0,
            sin: 0.0,
            zoom: k,
        },
        pat: Pat::Solid,
        home: (x as i32, y as i32),
    };
    mound(&mut ground, &c);
    let mut body = ground.sub(c.off.0, c.off.1, 0.0);
    figure(&mut body, &c, &rig, kind);
}

/// The shared animation: how the body, face and sprout move in each pose, whoever is drawn.
struct Rig {
    /// Dots the body is shifted across and down.
    dx: i32,
    dy: i32,
    eyes: Eyes,
    mouth: Mouth,
    /// Dots the eyes look across.
    look: i32,
    /// The sprout's lean in dots, and whether it has wilted.
    lean: i32,
    wilted: bool,
    /// A foot is lifted.
    tap: bool,
}
#[derive(Clone, Copy, PartialEq, Eq)]
enum Eyes {
    Open,
    Blink,
    Happy,
    Cross,
}
#[derive(Clone, Copy, PartialEq, Eq)]
enum Mouth {
    None,
    Smile,
    Frown,
}
impl Rig {
    fn of(c: &Ctx) -> Self {
        let t = c.t;
        let k = c.k.round() as i32;
        match c.pose {
            Pose::Working => Rig {
                dx: 0,
                dy: -i32::from(t % 4 >= 2),
                eyes: if t % 20 == 13 {
                    Eyes::Blink
                } else {
                    Eyes::Open
                },
                mouth: Mouth::None,
                look: 1,
                lean: [0, 1, 0, -1][(t / 2) % 4],
                wilted: false,
                tap: false,
            },
            Pose::Waiting => Rig {
                dx: 0,
                dy: 0,
                eyes: if t % 24 == 16 {
                    Eyes::Blink
                } else {
                    Eyes::Open
                },
                mouth: Mouth::None,
                look: [1, 1, 1, 0, 0, -1, -1, -1][(t / 3) % 8],
                lean: [0, 0, 1, 1, 0, 0, -1, -1][(t / 3) % 8],
                wilted: false,
                tap: t % 4 >= 2,
            },
            Pose::Done => Rig {
                dx: 0,
                dy: -[0, 1, 2, 1, 0, 0][t.min(5)] * k,
                eyes: Eyes::Happy,
                mouth: Mouth::Smile,
                look: 0,
                lean: 0,
                wilted: false,
                tap: false,
            },
            Pose::Failed => Rig {
                dx: [0, -1, 1, -1, 1, 0][t.min(5)],
                dy: k.max(1),
                eyes: Eyes::Cross,
                mouth: Mouth::Frown,
                look: 0,
                lean: 0,
                wilted: true,
                tap: false,
            },
        }
    }
}

/// The ground: a mound of moss across the foot of the canvas.
fn mound(p: &mut Pen, c: &Ctx) {
    let (mid, half) = c.mound();
    p.oval(mid, 21.2, half, 3.6, M);
    if c.tier > 0 {
        p.shaded(Pat::Half).oval(mid, 22.6, half * 0.8, 2.4, X);
    }
}

/// The two hands, where the arms end.
struct Hands {
    right: (f32, f32),
    left: (f32, f32),
}
impl Hands {
    /// The right hand where a prop wants it, and the left where the pose leaves it.
    fn with(c: &Ctx, right: (f32, f32)) -> Self {
        Hands {
            right,
            left: c.pick((-4.4, 14.4), (-4.3, 14.8), (-6.6, 5.4), (-4.4, 16.0)),
        }
    }
}

const CHECK: [&str; 4] = ["....#", "...#.", "#.#..", ".#..."];
const STAR: [&str; 3] = [".#.", "###", ".#."];
const BIG_STAR: [&str; 5] = ["..#..", ".###.", "#####", ".###.", "..#.."];
const DROP: [&str; 3] = [".#.", "###", ".#."];

/// The gardener, then its hat, prop and marks.
fn figure(p: &mut Pen, c: &Ctx, rig: &Rig, kind: &str) {
    let (hy, hr) = if c.tier == 0 { (8.0, 4.2) } else { (8.4, 4.7) };
    let foot = |lift: bool| if lift { -c.dots(1) } else { 0.0 };
    p.oval(-2.0, 17.8 + foot(false), 1.4, 0.85, B);
    p.oval(2.0, 17.8 + foot(rig.tap), 1.4, 0.85, B);
    if c.tier == 0 {
        p.oval(0.0, 14.2, 2.9, 2.5, B);
    } else {
        p.oval(0.0, 14.7, 3.3, 3.0, B);
    }
    let hands = match kind {
        "researcher" => lens(p, c),
        "worker" => can(p, c),
        _ => tool(p, c, kind),
    };
    arms(p, c, &hands);
    // the head, with a gap around it where it overlaps the body
    let gap = p.px(1.0);
    p.disc(0.0, hy, hr + gap, X);
    p.disc(0.0, hy, hr, B);
    if c.tier > 0 {
        // shade its far side
        let mut q = p.shaded(Pat::Half);
        q.fill((-hr, hy - hr, hr, hy + hr), X, |x, y| {
            let (a, b) = (x, y - hy);
            a * a + b * b <= hr * hr
                && (a - 0.3 * hr).powi(2) + (b + 0.3 * hr).powi(2) > (hr * 0.95).powi(2)
        });
    }
    face(p, c, rig, hy);
    sprout(p, c, rig, hy - hr);
    costume(p, kind, hy);
    marks(p, c, hy, hr);
}

fn arms(p: &mut Pen, c: &Ctx, hands: &Hands) {
    let shoulder = if c.tier == 0 { 12.6 } else { 12.4 };
    let reach = 2.7;
    p.line(reach, shoulder, hands.right.0, hands.right.1, 1.5, B);
    p.line(-reach, shoulder, hands.left.0, hands.left.1, 1.5, B);
    p.disc(hands.right.0, hands.right.1, 0.95, B);
    p.disc(hands.left.0, hands.left.1, 0.95, B);
}

/// The face: eyes low and close, a mouth when the mood has one.
fn face(p: &mut Pen, c: &Ctx, rig: &Rig, hy: f32) {
    let hc = (hy * c.k).round() as i32;
    let (gap, w, h) = [(2, 1, 2), (4, 2, 3), (6, 3, 5)][usize::from(c.tier)];
    let top = hc + i32::from(c.tier == 2);
    let l = rig.look;
    let (x0, x1) = (-(gap / 2 + w) + l, gap / 2 + l);
    match rig.eyes {
        Eyes::Open => {
            p.blk(x0, top, x0 + w, top + h, X);
            p.blk(x1, top, x1 + w, top + h, X);
        }
        Eyes::Blink => {
            p.blk(x0, top + h - 1, x0 + w, top + h, X);
            p.blk(x1, top + h - 1, x1 + w, top + h, X);
        }
        Eyes::Happy => {
            let arch: &[&str] = match c.tier {
                0 => &["#"],
                1 => &[".#.", "#.#"],
                _ => &["..#..", ".#.#.", "#...#"],
            };
            let (aw, _) = (arch[0].len() as i32, arch.len() as i32);
            for x in [x0 - (aw - w) / 2, x1 - (aw - w) / 2] {
                p.cut(x, top, arch);
            }
        }
        Eyes::Cross => {
            let cross: &[&str] = match c.tier {
                0 => &["#.", ".#"],
                1 => &["#.#", ".#.", "#.#"],
                _ => &["#...#", ".#.#.", "..#..", ".#.#.", "#...#"],
            };
            let cw = cross[0].len() as i32;
            for x in [x0 - (cw - w) / 2, x1 - (cw - w) / 2] {
                p.cut(x, top, cross);
            }
        }
    }
    let low = top + h;
    let mouth: &[&str] = match (rig.mouth, c.tier) {
        (Mouth::None, _) => &[],
        (Mouth::Smile, 0) => &["#..#", ".##."],
        (Mouth::Smile, 1) => &["#...#", ".###."],
        (Mouth::Smile, _) => &["#.....#", ".#...#.", "..###.."],
        (Mouth::Frown, 0) => &[".##.", "#..#"],
        (Mouth::Frown, 1) => &[".###.", "#...#"],
        (Mouth::Frown, _) => &["..###..", ".#...#.", "#.....#"],
    };
    if let Some(row) = mouth.first() {
        let off = if c.tier == 0 { 0 } else { 1 };
        p.cut(-(row.len() as i32) / 2, low + off, mouth);
    }
}

impl Pen<'_> {
    /// A small picture cut out of what is drawn, the top left at whole dots from the origin.
    fn cut(&mut self, x: i32, y: i32, art: &[&str]) {
        let k = self.xf.zoom;
        for (j, row) in art.iter().enumerate() {
            for (i, ch) in row.chars().enumerate() {
                if ch == '#' {
                    let (a, b) = ((x + i as i32) as f32 / k, (y + j as i32) as f32 / k);
                    self.rect(a, b, a + 1.0 / k, b + 1.0 / k, X);
                }
            }
        }
    }
}

/// The sprout on the head, which sways, stands up straight when pleased and wilts when it has failed.
fn sprout(p: &mut Pen, c: &Ctx, rig: &Rig, top: f32) {
    let lean = c.dots(rig.lean);
    if rig.wilted {
        p.line(0.0, top + 0.6, 1.2, top - 1.2, 1.0, M);
        p.sub(2.0, top - 0.2, 1.1).oval(0.0, 0.0, 1.5, 0.75, M);
    } else {
        p.line(0.0, top + 0.6, lean * 0.5, top - 2.0, 1.0, S);
        p.sub(lean + 1.3, top - 2.3, -0.45)
            .oval(0.0, 0.0, 1.5, 0.75, S);
        if c.tier > 0 {
            p.sub(lean - 1.2, top - 1.6, 0.5)
                .oval(0.0, 0.0, 1.2, 0.6, S);
        }
    }
}

/// Marks that go with the mood: thoughts while waiting, a check and sparkles when done, a drop of sweat when failed.
fn marks(p: &mut Pen, c: &Ctx, hy: f32, hr: f32) {
    let z = if c.tier == 2 { 2 } else { 1 };
    match c.pose {
        Pose::Waiting => {
            let shown = 1 + (c.t / 3) % 3;
            for i in 0..shown {
                let (x, y) = (
                    hr + 0.8 + i as f32 * 2.0 * z as f32 / c.k * 1.4,
                    hy - hr - 0.5 - i as f32 * 1.1,
                );
                p.bits(x, y, if z == 2 { &["##", "##"] } else { &["#"] }, 1, D);
            }
        }
        Pose::Done => {
            p.bits(hr + 2.4, hy - hr - 1.0, &CHECK, z, S);
            for (x, y) in [(0.0, 0.8), (0.8, 0.0), (-0.8, 0.0), (0.0, -0.8)] {
                p.disc(x, hy - hr - 1.6 + y, 0.65, S);
            }
            p.disc(0.0, hy - hr - 1.6, 0.55, B);
            if c.t > 0 {
                for (i, (x, y)) in [(-6.0, 3.5), (6.4, 3.0), (-3.4, 0.6), (3.8, 0.8)]
                    .into_iter()
                    .enumerate()
                {
                    if (c.t + i).is_multiple_of(2) {
                        p.bits(x, y, if c.tier == 0 { &STAR } else { &BIG_STAR }, 1, S);
                    }
                }
            }
        }
        Pose::Failed => {
            let fall = [0.0, 0.0, 0.6, 1.2, 1.8, 2.4][c.t.min(5)];
            p.bits(-hr - 0.6, hy - 1.5 + fall, &DROP, 1, S);
            p.line(hr + 2.0, 1.0, hr + 2.0, 3.3, 1.1, E);
            p.disc(hr + 2.0, 5.0, 0.6, E);
        }
        Pose::Working => (),
    }
}

/// Where the mound stands under a prop on the ground at `x`, for things that rest on it.
fn ground_pen<'a>(p: &'a mut Pen, c: &Ctx) -> Pen<'a> {
    p.sub(-c.off.0, -c.off.1, 0.0)
}

fn crack(p: &mut Pen, x: f32, y: f32, s: f32) {
    let t = p.px(1.0);
    p.line(x, y, x + 0.6 * s, y + 0.9 * s, t, E);
    p.line(x + 0.6 * s, y + 0.9 * s, x - 0.2 * s, y + 1.7 * s, t, E);
    p.line(x - 0.2 * s, y + 1.7 * s, x + 0.5 * s, y + 2.6 * s, t, E);
}

/// A rotation of a point about the origin.
fn spin(x: f32, y: f32, turn: f32) -> (f32, f32) {
    let (s, c) = turn.sin_cos();
    (c * x - s * y, s * x + c * y)
}

// ---- props: each is drawn with its grip at the origin of its own pen and returns where the hands are

/// A watering can pours on a seedling, which flowers when the work is done.
fn can(p: &mut Pen, c: &Ctx) -> Hands {
    let (grip, turn) = match c.pose {
        Pose::Working => ((5.0, 8.2), 0.95 + 0.05 * c.wave(8)),
        Pose::Waiting => ((4.6, 13.6), 0.0),
        Pose::Done => ((5.8, 6.4), -0.25),
        Pose::Failed => ((4.8, 16.2), 1.6),
    };
    {
        let mut q = p.sub(grip.0, grip.1, turn);
        q.arc(0.2, 2.2, 2.0, 0.9, (PI, TAU), T);
        q.rect(-2.2, 2.2, 2.4, 6.2, T);
        q.line(2.4, 5.0, 5.6, 1.4, 1.0, T);
        q.line(5.1, 1.9, 6.5, 0.6, 1.4, T);
    }
    let sx = 10.2;
    let mut g = ground_pen(p, c);
    let base = c.ground(sx) + 0.4;
    match c.pose {
        Pose::Working => {
            let (tx, ty) = spin(6.0, 1.2, turn);
            for i in 0..3 {
                let fall = ((c.t + i * 3) % 8) as f32;
                g.dot(
                    grip.0 + tx + 0.6 + 0.2 * i as f32,
                    grip.1 + ty + 0.8 + fall * 0.55,
                    S,
                );
            }
            g.line(sx, base, sx, base - 2.6, 1.0, F);
            g.sub(sx + 1.2, base - 2.6, -0.5)
                .oval(0.0, 0.0, 1.3, 0.7, F);
            g.sub(sx - 1.2, base - 1.6, 0.5).oval(0.0, 0.0, 1.1, 0.6, F);
        }
        Pose::Waiting => {
            g.line(sx, base, sx, base - 1.6, 1.0, F);
            g.sub(sx + 1.0, base - 1.8, -0.5)
                .oval(0.0, 0.0, 1.2, 0.6, F);
        }
        Pose::Done => {
            g.line(sx, base, sx, base - 4.0, 1.0, F);
            g.sub(sx + 1.3, base - 2.0, -0.5)
                .oval(0.0, 0.0, 1.3, 0.7, F);
            g.sub(sx - 1.3, base - 1.2, 0.5).oval(0.0, 0.0, 1.1, 0.6, F);
            g.ring(sx, base - 4.8, 1.3, 1.0, S);
            g.disc(sx, base - 4.8, 0.5, S);
        }
        Pose::Failed => {
            g.line(sx, base, sx + 0.8, base - 1.6, 1.0, M);
            g.sub(sx + 1.8, base - 1.0, 1.2).oval(0.0, 0.0, 1.2, 0.6, M);
        }
    }
    Hands::with(c, (grip.0, grip.1))
}

/// A lens searches the page of an open book.
fn lens(p: &mut Pen, c: &Ctx) -> Hands {
    let slide = c.wave(12);
    let (grip, turn) = match c.pose {
        Pose::Working => ((6.0 + 1.8 * slide, 14.0), 0.0),
        Pose::Waiting => ((4.6, 14.2), 0.4),
        Pose::Done => ((6.2, 7.0), 0.0),
        Pose::Failed => ((4.6, 16.0), 0.0),
    };
    {
        let mut q = p.sub(grip.0, grip.1, turn);
        q.line(0.0, 0.0, 1.4, -2.2, 1.1, T);
        q.ring(3.0, -4.2, 2.4, 1.0, T);
        if c.pose == Pose::Failed {
            crack(&mut q, 2.4, -5.8, 1.0);
        } else if c.t % 6 < 2 && c.pose != Pose::Waiting {
            q.dot(2.2, -5.2, S);
        }
    }
    let mut g = ground_pen(p, c);
    let y = c.ground(10.0) - 3.2;
    g.rect(7.2, y, 9.9, y + 3.0, T);
    g.rect(10.3, y, 13.0, y + 3.0, T);
    Hands::with(c, grip)
}

/// Headwear stays attached to the character when the body moves.
fn costume(p: &mut Pen, job: &str, hy: f32) {
    match job {
        "coder" | "operator" => {
            p.arc(0.0, hy, 5.3, 0.9, (PI, TAU), T);
            for side in [-1.0, 1.0] {
                p.oval(side * 5.0, hy + 0.3, 1.0, 2.1, T);
            }
            if job == "operator" {
                p.line(-5.4, hy + 1.0, -2.8, hy + 3.6, 0.7, T);
            }
        }
        "researcher" | "tester" => {
            for x in [-2.05, 2.05] {
                if job == "tester" {
                    p.rect(x - 2.1, hy - 1.3, x + 2.1, hy + 2.3, T);
                    p.rect(x - 1.2, hy - 0.5, x + 1.2, hy + 1.6, X);
                } else {
                    p.ring(x, hy + 0.9, 1.88, 0.6, X);
                    p.arc(x, hy + 0.9, 2.05, 0.5, (PI, TAU), S);
                }
            }
        }
        "reviewer" => {
            p.rect(-4.6, 4.7, 4.6, 6.5, F);
            p.line(1.0, 6.1, 6.2, 6.1, 1.2, S);
        }
        "designer" => {
            let mut hat = p.sub(-0.7, 4.4, -0.24);
            hat.oval(0.0, 0.0, 5.4, 1.65, T);
            hat.line(0.0, -1.4, -0.6, -2.6, 0.8, T);
        }
        "explorer" | "architect" => {
            let ink = if job == "architect" { S } else { T };
            p.arc(0.0, 7.0, 4.2, 1.5, (PI, TAU), ink);
            p.line(-5.6, 6.0, 5.6, 6.0, 1.2, ink);
            if job == "architect" {
                p.rect(-0.6, 2.0, 0.6, 5.4, T)
            } else {
                p.rect(-4.1, 4.1, 4.1, 5.2, M)
            }
        }
        "profiler" => {
            p.line(-4.4, 6.6, 4.4, 5.6, 1.6, S);
            p.line(-4.0, 6.6, -6.3, 5.2, 0.9, S);
        }
        "animator" => {
            p.line(-2.6, 12.8, 2.6, 12.8, 1.5, T);
            p.line(-2.6, 13.0, -4.8, 15.7, 1.1, T);
        }
        "writer" => p.sub(-3.5, 4.2, 0.5).oval(0.0, 0.0, 0.8, 3.0, S),
        "librarian" => p.arc(0.0, 5.0, 1.8, 1.0, (0.0, PI), T),
        _ => {}
    }
}

/// The tool occupies the right side of the same 20-unit design box. Gestures slow
/// to a rest on a wait, lift in celebration, and drop on failure.
fn tool(p: &mut Pen, c: &Ctx, job: &str) -> Hands {
    let wave = c.pick(c.wave(10), 0.0, 0.0, 0.0);
    let tick = if c.pose == Pose::Working { c.t % 8 } else { 0 };
    let y = c.pick(11.6, 12.9, 9.8, 13.3);
    let mut q = p.sub(8.2, y, c.pick(0.0, 0.08, -0.08, 0.18));
    let mut grip = (4.9, y + 1.4);
    match job {
        "coder" => {
            q.rect(-3.1, -2.9, 4.2, 2.5, T);
            q.rect(-2.3, -2.2, 3.4, 1.8, X);
            for i in 0..3 {
                q.line(
                    -1.7,
                    i as f32 * 1.1 - 1.4,
                    0.1 + ((tick + i) % 4) as f32 * 0.8,
                    i as f32 * 1.1 - 1.4,
                    0.45,
                    S,
                );
            }
            q.line(-5.0, 3.1, 4.4, 3.1, 1.0, T);
            grip = (4.6, y + 2.3 + wave * 0.6);
        }
        "reviewer" => {
            q.rect(-2.7, -3.7, 3.3, 4.0, T);
            q.rect(-2.0, -2.8, 2.6, 3.3, X);
            q.rect(-1.1, -4.3, 1.4, -3.0, F);
            for i in 0..3 {
                let row = i as f32 * 1.8 - 1.6;
                q.line(-1.1, row, 1.7, row, 0.6, S);
            }
            q.line(-3.6, 3.4, -0.6, -1.5 + wave * 1.8, 0.9, B);
        }
        "debugger" => {
            q.line(-3.6, 2.4, 0.0, -1.0 + wave, 1.0, T);
            q.ring(1.4, -2.6 + wave, 2.7, 0.7, T);
            q.shaded(Pat::Sparse).disc(1.4, -2.6 + wave, 2.1, S);
            let x = 1.0 + wave * 1.6;
            q.oval(x, 2.8, 1.15, 1.4, E);
            for dy in [2.1, 3.3] {
                q.line(x - 1.7, dy, x + 1.7, dy, 0.5, E)
            }
        }
        "tester" => {
            q.poly(
                &[
                    (-1.3, -3.0),
                    (1.3, -3.0),
                    (1.3, -0.4),
                    (4.0, 4.0),
                    (-4.0, 4.0),
                    (-1.3, -0.4),
                ],
                T,
            );
            q.poly(&[(0.0, -0.7), (2.7, 3.2), (-2.7, 3.2)], F);
            for i in 0..3 {
                q.disc(
                    i as f32 - 0.9,
                    -3.9 - ((tick + 2 * i) % 6) as f32 * 0.66,
                    0.56,
                    S,
                )
            }
        }
        "profiler" => {
            q.ring(0.0, 0.0, 3.7, 1.0, T);
            q.rect(-0.8, -5.5, 0.8, -3.9, S);
            let (tx, ty) = spin(0.0, -2.8, tick as f32 * TAU / 8.0);
            q.line(0.0, 0.0, tx, ty, 0.8, B);
        }
        "designer" => {
            q.oval(0.6, 1.4, 3.7, 2.9, T);
            for (x, v) in [(-1.4, E), (0.5, F), (2.5, B)] {
                q.disc(x, 1.0, 0.8, v)
            }
            q.disc(0.2, 3.2, 0.7, X);
            q.line(-3.4, 1.0, -0.6 + wave * 1.8, -4.7, 0.85, S);
            q.disc(-0.6 + wave * 1.8, -4.7, 0.9, B);
        }
        "writer" => {
            q.rect(-2.6, 1.8, 4.0, 4.7, T);
            q.line(-1.9, 3.0, 1.6 + wave, 3.0, 0.6, X);
            let mut feather = q.sub(-2.0 + wave, 2.1, 0.51);
            feather.oval(0.0, -5.2, 1.45, 3.9, S);
            feather.line(0.0, 0.0, 0.0, -7.6, 0.55, B);
        }
        "animator" => {
            q.shaded(Pat::Dense).rect(-3.4, -1.2, 3.7, 3.5, T);
            q.line(-2.3, 1.6, 2.5, 1.6, 0.6, X);
            let mut slate = q.sub(-3.4, -1.5, -0.38 - 0.38 * wave);
            slate.rect(0.0, -1.6, 7.0, 0.0, S);
            for x in [1.0, 3.0, 5.0] {
                slate.line(x, 0.0, x + 0.9, -1.6, 0.7, X)
            }
        }
        "planner" => {
            q.rect(-3.1, -3.2, 3.6, 3.8, T);
            q.rect(-3.1, -2.9, 3.6, -1.4, F);
            for x in [-1.7, 1.7] {
                q.line(x, -4.3, x, -2.2, 0.8, S)
            }
            for i in 0..6 {
                q.disc(
                    -1.8 + 2.1 * (i % 3) as f32,
                    0.2 + 2.0 * (i / 3) as f32,
                    0.77,
                    if i == tick % 6 { B } else { X },
                );
            }
        }
        "explorer" => {
            let mut glasses = q.sub(0.0, -1.7 + wave, 0.2 * wave);
            for x in [-1.9, 1.9] {
                glasses.rect(x - 1.4, -2.2, x + 1.4, 0.7, T);
                glasses.disc(x, 1.0, 1.9, S);
                glasses.disc(x, 1.0, 1.05, X);
            }
            grip = (5.4, y - 0.6 + wave);
        }
        "architect" => {
            q.rect(-3.5, -2.5, 3.9, 3.3, B);
            for x in [-3.5, 3.9] {
                q.line(x, -3.4, x, 3.9, 1.0, T)
            }
            q.rect(-2.1, -1.2, 2.6, 1.9, X);
            q.line(-0.6, -0.9, -0.6, 0.6 + wave, 0.7, S);
        }
        "analyst" => {
            for (i, x) in [-1.6, 0.6, 2.8].into_iter().enumerate() {
                q.rect(
                    x - 0.7,
                    1.0 - i as f32 * 2.0 + wave,
                    x + 0.7,
                    3.1,
                    [T, F, B][i],
                );
            }
            q.line(-3.0, 3.9, 4.0, 3.9, 0.6, T);
            q.line(-4.0, 1.2, 0.9 + wave * 2.0, -3.9, 0.7, S);
        }
        "operator" => {
            q.rect(-2.4, -2.6, 2.9, 4.2, T);
            q.rect(-1.6, -1.8, 2.1, 0.0, X);
            q.line(-1.5, -2.4, -1.7, -6.2, 0.9, T);
            for i in 0..3 {
                q.line(-1.4, 1.0 + i as f32, 1.4, 1.0 + i as f32, 0.55, X)
            }
            q.arc(
                -1.6,
                -6.1,
                1.6 + tick as f32 * 0.45,
                0.72,
                (-FRAC_PI_2, 0.05),
                S,
            );
        }
        "librarian" => {
            for (i, color) in [B, T, F, S].into_iter().enumerate() {
                let x = if i == 3 {
                    wave * 1.3
                } else {
                    (i % 2) as f32 - 0.5
                };
                let y = 2.5 - i as f32 * 2.05;
                q.rect(x - 3.3, y, x + 3.3, y + 1.8, color);
                q.line(x - 1.8, y + 0.9, x + 2.3, y + 0.9, 0.6, X);
            }
        }
        _ => return can(p, c),
    }
    Hands::with(c, grip)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;
    use unicode_width::UnicodeWidthChar;

    #[test]
    fn all_specialists_have_distinct_tools_and_state_actions_at_each_size() {
        let tools: serde_json::Value =
            serde_json::from_str(include_str!("../../assets/tools.json")).unwrap();
        let list = tools
            .as_array()
            .unwrap()
            .iter()
            .find(|tool| tool["name"] == "worker_start")
            .unwrap()["inputSchema"]["properties"]["specialist"]["enum"]
            .as_array()
            .unwrap();
        assert_eq!(list.len(), 15);
        for (width, height) in [(10, 5), (16, 7), (23, 11), (34, 17)] {
            let mut portraits = HashSet::new();
            for job in list.iter().map(|v| v.as_str().unwrap()).chain(["worker"]) {
                let mut poses = HashSet::new();
                for pose in [Pose::Working, Pose::Waiting, Pose::Done, Pose::Failed] {
                    let at = |t| draw(job, pose, t, width, height, super::super::CREW);
                    let first = at(0);
                    assert_eq!(first.len(), height);
                    for row in &first {
                        assert_eq!(row.len(), width);
                        for &(tone, ch) in row {
                            assert!(tone < 26 && ch.width() == Some(1));
                            assert!(ch == ' ' || ('\u{2801}'..='\u{28ff}').contains(&ch));
                        }
                    }
                    assert!(poses.insert(first.clone()), "static {job} {pose:?} {width}");
                    assert!(
                        (1..=5).any(|t| at(t) != first),
                        "no motion {job} {pose:?} {width}"
                    );
                    if matches!(pose, Pose::Done | Pose::Failed) {
                        assert_eq!(at(6), at(1000));
                    }
                    if pose == Pose::Working {
                        assert!(portraits.insert(first), "shared prop {job} at {width}")
                    }
                }
            }
        }
    }
}
