"""What the mod draws, ported from fern/hooks so the demos show its real frames.

The words and the empty pane's fern are read straight from the mod's source, so a new word or a redrawn fern
shows up in the demos on the next build.
"""
import os, re
from brand import FROND, SPROUT, MOSS, CROZIER, TEXT, SEC, DIM, LINE, EMBER
from term import EMOJI, width

HOOKS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "fern", "hooks")
TONES = {"FROND": FROND, "SPROUT": SPROUT, "MOSS": MOSS, "CROZIER": CROZIER, "undefined": None}


def _source(name):
    with open(os.path.join(HOOKS, name), encoding="utf-8") as f:
        return f.read()


def words():
    """Every set in words.ts, in its own order: {name: [words]}."""
    src = _source("words.ts")
    sets = {}
    for const, name in [("WORKING", "working"), ("AGENT_STATES", "agent"), ("DONE_WORDS", "done"),
                        ("FAILED_WORDS", "failed"), ("IDLE_PHRASES", "idle"), ("TURN_ENDS", "turnEnd")]:
        body = re.search(rf"export const {const}: readonly string\[\] = \[(.*?)\n\]", src, re.S).group(1)
        sets[name] = re.findall(r"'([^']*)'", body)
    return sets


def art(name="FERN"):
    """The empty pane's drawing as rows of (text, tone) runs."""
    src = _source("register.tsx")
    body = re.search(rf"export const {name}: Art = \[\n(.*?)\n\]\n", src, re.S).group(1)
    return [[(t, TONES[tone]) for t, tone in re.findall(r"\['([^']*)', (\w+)\]", line)]
            for line in body.split("\n") if line.strip().startswith("[[")]


# The pane, as register.tsx lays it out.
GUTTER, MARK, GAP = 1, 3, 2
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


DOT_BITS = [[0x01, 0x02, 0x04, 0x40], [0x08, 0x10, 0x20, 0x80]]


def braille_row(dots, cells, row):
    out = ""
    for cell in range(cells):
        bits = 0
        for column in range(2):
            for dot in range(4):
                if (cell * 2 + column, row * 4 + dot) in dots:
                    bits |= DOT_BITS[column][dot]
        out += chr(0x2800 + bits)
    return out


# The band under the prompt, as surfaces.tsx lays out its left side at full width.
BAR_CELLS = 12


def context_bar(percent, cells=BAR_CELLS):
    steps = cells * 2
    dots = steps if percent >= 100 else min(steps - 1, max(1 if percent > 0 else 0, js_round(percent / 100 * steps)))
    fill = "⠶" * (dots // 2) + ("⠖" if dots % 2 else "")
    tone = EMBER if percent > 90 else CROZIER if percent >= 70 else FROND
    return [(fill, tone), ("⠒" * (cells - len(fill)), MOSS)]


def band_left(place, model, percent, running):
    segs = [(SEPARATOR.join([place, model]), DIM), (SEPARATOR, DIM)] + context_bar(percent) + [(f" {percent}%", DIM)]
    if running:
        segs += [(SEPARATOR, DIM), ("•" * min(running, 6), FROND)]
    return segs


def js_round(v):
    return int(v + 0.5) if v >= 0 else -int(-v + 0.5)


def frond_bar(reached, total, cells):
    count = f" {reached}/{total}"
    inside = max(2, cells - 1 - len(count))
    is_open = total > 0 and reached >= total
    grown = inside - 2 if is_open else (0 if total == 0 else js_round(reached / total * (inside - 1)))
    w = grown * 2
    dots = {(x, 5) for x in range(w)}
    i = base = 0
    while base < w - 1:
        length = 1 + js_round(2 * (1 - base / w))
        side = -1 if i % 2 == 0 else 1
        for k in range(1, length + 1):
            if base + k < w:
                dots.add((base + k, 5 + side * k))
        i += 1
        base += 3
    tip = EMOJI if is_open else "@"
    stem = "⠒" * max(0, inside - grown - width(tip))
    return {"above": braille_row(dots, grown, 0), "frond": braille_row(dots, grown, 1), "tip": tip,
            "open": is_open, "stem": stem, "count": count}


def head_row(card, cells, now):
    live = card["outcome"] == "running"
    time = stopwatch((card.get("finished") or now) - card["start"])
    name = (card["type"], TEXT if live else SEC)
    model = [gap(GAP), (card["model"], DIM)]
    if card["outcome"] == "failed":
        mark = ("✗", EMBER)
    elif card["outcome"] == "done":
        mark = (EMOJI, None)
    else:
        mark = (SPIN, FROND)
    mark_cells = 1 if mark[0] == SPIN else width(mark[0])
    left = [gap(GUTTER), mark, gap(MARK - mark_cells), name] + model
    left_w = GUTTER + MARK + width(card["type"]) + GAP + width(card["model"])
    room = cells - GUTTER - left_w - 1 - GAP - len(time)
    tone = EMBER if card["outcome"] == "failed" else DIM
    plain = {"failed": ["wilted"], "done": ["frond"]}.get(card["outcome"], [])
    word = next((w for w in [card["mood"]] + plain if width(w) <= room), None)
    right = [(time, DIM)] if word is None else [(word, tone), gap(GAP), (time, DIM)]
    return spread(left, right, cells - GUTTER)


def detail_rows(card, cells):
    inner = max(1, cells - GUTTER - MARK - GUTTER)
    rows = [[(fit(card["task"], inner), SEC)]]
    plan = card.get("plan")
    if plan:
        reached, names = plan
        bar = frond_bar(reached, len(names), inner)
        rows.append([gap(1), (bar["above"], FROND)])
        rows.append([("⠒", MOSS), (bar["frond"], FROND), (bar["tip"], None if bar["open"] else CROZIER),
                     (bar["stem"], MOSS), (bar["count"], SEC)])
        now = names[reached] if reached < len(names) else "all reached"
        rows.append([(fit(now, inner), DIM)])
    elif card.get("step"):
        rows.append([(fit(card["step"], inner), DIM)])
    return [[gap(GUTTER), ("└" if i == len(rows) - 1 else "│", DIM), gap(MARK - 1)] + r for i, r in enumerate(rows)]


def header(board, cells):
    count = lambda pred: sum(1 for c in board if pred(c))
    parts = []
    n = count(lambda c: c["outcome"] == "running")
    if n:
        parts.append([(f"{n} unfurling", SEC)])
    n = count(lambda c: c["outcome"] == "done")
    if n:
        parts.append([(f"{n} frond", SPROUT)])
    n = count(lambda c: c["outcome"] == "failed")
    if n:
        parts.append([(f"{n} wilted", EMBER)])
    if not parts:
        tally = [("dormant", DIM)]
    else:
        tally = []
        for i, p in enumerate(parts):
            tally += ([] if i == 0 else [(SEPARATOR, SEC)]) + p
    return spread([gap(GUTTER), ("@", CROZIER), gap(1), ("fern", TEXT)], tally, cells - GUTTER)


def empty_rows(cells, height, caption, drawings):
    """The largest drawing that fits, then the caption under it, centered both ways, as emptyRows does."""
    room = max(1, height - 2)
    art_w = lambda a: max(sum(width(t) for t, _ in row) for row in a)
    fits = lambda a: len(a) + 2 <= room and art_w(a) + 2 * GUTTER <= cells
    drawing = next((a for a in drawings if fits(a)), [])
    block = 1 if not drawing else len(drawing) + 2
    top = max(0, (room - block) // 2)
    indent = gap((cells - (art_w(drawing) if drawing else 0)) // 2)
    drawn = [[indent] + [(t, tone) for t, tone in row] for row in drawing]
    cap = fit(caption, cells - 2 * GUTTER)
    under = [[]] if drawing else []
    return [[] for _ in range(top)] + drawn + under + [[gap((cells - width(cap)) // 2), (cap, DIM)]]


def pane_lines(board, cells, now, height, caption="", drawings=()):
    out = [header(board, cells), [gap(GUTTER), ("─" * (cells - 2 * GUTTER), LINE)]]
    if not board:
        return out + empty_rows(cells, height, caption, drawings)
    live = sorted([c for c in board if c["outcome"] == "running"], key=lambda c: c["start"])
    ended = sorted([c for c in board if c["outcome"] != "running"], key=lambda c: -(c.get("finished") or 0))
    for i, c in enumerate(live):
        if i:
            out.append([])
        out.append(head_row(c, cells, now))
        out += detail_rows(c, cells)
    if live and ended:
        out.append([])
    return out + [head_row(c, cells, now) for c in ended]
