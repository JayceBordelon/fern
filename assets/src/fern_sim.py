"""What the mod draws, ported from fern/hooks so the demos show its real frames.

The words are read straight from the mod's source and the empty pane's garden is played by the mod's own garden
module (through bun), so a new word or a redrawn gardener shows up in the demos on the next build.
"""
import json, os, re, subprocess
from brand import FROND, MOSS, CROZIER, TEXT, SEC, DIM, LINE, EMBER, GARDENER, TOKENS
from term import width

HOOKS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "fern", "hooks")
# Every token by its name in the mod, the crew's colors among them.
TONES = {**{name.lower(): hex_ for name, hex_ in TOKENS.items()}, "secondary": SEC, None: None}


def _source(name):
    with open(os.path.join(HOOKS, name), encoding="utf-8") as f:
        return f.read()


def words():
    """Every set in words.ts, in its own order: {name: [words]}."""
    src = _source("words.ts")
    sets = {}
    for const, name in [("WORKING", "working"), ("DONE_WORDS", "done"),
                        ("FAILED_WORDS", "failed"), ("IDLE_PHRASES", "idle"), ("TURN_ENDS", "turnEnd")]:
        body = re.search(rf"export const {const}: readonly string\[\] = \[(.*?)\n\]", src, re.S).group(1)
        sets[name] = re.findall(r"'([^']*)'", body)
    return sets


def garden(columns, rows, seed, count, caption="", plan=(), pod=0):
    """The empty pane's garden for a pane body: [(ms, rows of (text, tone) runs)], the still frame first. With a
    `plan` of behavior names it plays those in order, else `count` picked at random. A `pod` stage starts it with
    a pod already on the fern."""
    script = os.path.join(os.path.dirname(os.path.abspath(__file__)), "garden_frames.ts")
    out = subprocess.run(["bun", script, str(columns), str(rows), str(seed), str(count), caption, ",".join(plan), str(pod)], check=True, capture_output=True, text=True).stdout
    return [(f["ms"], [[(t, TONES[tone]) for t, tone in row] for row in f["rows"]]) for f in json.loads(out)["frames"]]


def pane(columns, rows, at=None):
    """The Agents pane through a run, drawn by the mod's own paneLines: (tick in ms, [rows of (text, tone) runs]),
    every frame of the run, or with `at` seconds only the frame at that moment."""
    here = os.path.dirname(os.path.abspath(__file__))
    args = [str(columns), str(rows)] + ([] if at is None else [str(at)])
    out = subprocess.run(["bun", "--preload", os.path.join(here, "engine_shim.ts"), os.path.join(here, "pane_frames.ts")] + args,
                         check=True, capture_output=True, text=True, cwd=here).stdout
    data = json.loads(out)
    return data["tick"], [[[(t, TONES[tone]) for t, tone in row] for row in frame] for frame in data["frames"]]


# The pane, as register.tsx lays out its header.
GUTTER = 1
SEPARATOR = " · "
COIL = ["⠈", "⠘", "⠸", "⢸", "⣸", "⣼", "⣾", "⣿", "⣷", "⣧", "⣇", "⡇", "⠇", "⠃"]
SPIN = "\x00coil"  # a cell holding the coil, which the animation spins on its own clock


def stopwatch(ms):
    total = max(0, int(ms // 1000))
    return f"{total // 60:02d}:{total % 60:02d}"


def fit(text, cells):
    if width(text) <= cells:
        return text
    if cells < 1:
        return ""
    return text[:cells - 1].rstrip() + "…"


def seg_width(segs):
    return sum(width(t) for t, _ in segs)


def gap(n):
    return (" " * max(0, n), None)


def spread(left, right, cells):
    room = cells - seg_width(right)
    kept, used = [], 0
    for text, tone in left:
        cut = fit(text, room - used) if text != SPIN else text
        if cut == "":
            break
        kept.append((cut, tone))
        used += 1 if text == SPIN else width(cut)
        if cut != text and text != SPIN:
            break
    return kept + [gap(cells - used - seg_width(right))] + right


# The band under the prompt, as surfaces.tsx lays out its left side at full width.
BAR_CELLS = 12


def context_bar(percent, cells=BAR_CELLS):
    steps = cells * 2
    dots = steps if percent >= 100 else min(steps - 1, max(1 if percent > 0 else 0, js_round(percent / 100 * steps)))
    fill = "⠶" * (dots // 2) + ("⠖" if dots % 2 else "")
    tone = EMBER if percent > 90 else CROZIER if percent >= 70 else FROND
    return [(fill, tone), ("⠒" * (cells - len(fill)), MOSS)]


def js_round(v):
    return int(v + 0.5) if v >= 0 else -int(-v + 0.5)


def band_left(place, model, percent, running):
    segs = [(SEPARATOR.join([place, model]), DIM), (SEPARATOR, DIM)] + context_bar(percent) + [(f" {percent}%", DIM)]
    if running:
        segs += [(SEPARATOR, DIM), ("•" * min(running, 6), FROND)]
    return segs


def empty_pane(cells, height, caption, art):
    """The empty pane as the mod draws it: the header, dormant, its rule, then the garden filling the body with the
    caption on its bottom row, or the caption alone when there is no room for it."""
    out = [spread([gap(GUTTER), (GARDENER, FROND), gap(1), ("fern", TEXT)], [("dormant", DIM)], cells - GUTTER),
           [gap(GUTTER), ("─" * (cells - 2 * GUTTER), LINE)]]
    room = max(1, height - 2)
    if art is not None and len(art) == room:
        return out + [[(t, tone) for t, tone in row] for row in art]
    cap = fit(caption, cells - 2 * GUTTER)
    return out + [[] for _ in range((room - 1) // 2)] + [[gap((cells - width(cap)) // 2), (cap, DIM)]]
