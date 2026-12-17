"""The README's animated demos, drawn from the mod's own frames and words.

    uv run --with fonttools python build_demo.py ..

writes demo-pane.svg, demo-spinner.svg, demo-empty.svg and demo-transcript.svg into the folder given.
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from brand import *
from term import width, EMOJI
from fern_sim import words, garden, pane, empty_pane, stopwatch, band_left, seg_width, SPIN, SEPARATOR, gap
from scene import Grid, Composer, rows_to_items, ground

OUT = sys.argv[1]
WORDS = words()
# The main model as the band and the claude header name it.
MODEL = "Opus 5.5"


def word(kind, w):
    assert w in WORDS[kind], f"{w!r} is not in the {kind} set"
    return w


def window(grid, cols, rows, title, pad=16, tb=34):
    """A terminal window around `cols` by `rows` cells: its size, its chrome, and where cell (0, 0) sits."""
    w = round(cols * grid.cw + 2 * pad)
    h = round(tb + rows * grid.lh + 2 * pad - 4)
    x0, y0 = pad, tb + pad - 2 + 0.705 * grid.lh
    chrome = (f'<rect width="{w}" height="{h}" rx="12" fill="{BG}"/>'
              f'<path d="M0 {tb - 0.5}H{w}" stroke="{LINE}"/>'
              + "".join(f'<circle cx="{18 + i * 16}" cy="{tb / 2}" r="5" fill="{LINE}"/>' for i in range(3)))
    border = f'<rect x="0.5" y="0.5" width="{w - 1}" height="{h - 1}" rx="11.5" fill="none" stroke="{LINE}"/>'
    title_items = rows_to_items(Grid(12, 16), w / 2 - width(title) * 12 * 0.6 / 2, tb / 2 + 4, [[(title, DIM)]])
    return w, h, x0, y0, chrome, border, title_items


def write(name, w, h, label, comp, chrome, body, border):
    svg = (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {w} {h}" width="{w}" height="{h}" role="img" '
           f'aria-label="{label}"><title>{label}</title>{comp.defs_svg()}{chrome}{body}{border}</svg>\n')
    with open(f"{OUT}/{name}", "w", encoding="utf-8") as f:
        f.write(svg)
    print(name, len(svg) // 1024, "KB")


# The hero: the Agents pane through a whole run, drawn frame by frame by the mod's own paneLines. The big gardener
# tends his fern, then a friend comes for each agent that starts, each in its own color, and helps him grow it on
# the same ground while its track over the scene opens on a coil and fills a milestone at a time. A crowd fills the
# scene to eight with a +n for the rest, a wilted friend's track ends in a cross, the others finish with a check,
# stretch, wave and walk off, and the garden opens out.
PANE_CELLS, PANE_ROWS = 44, 38


def hero():
    grid = Grid(15, 20)
    tick, frames = pane(PANE_CELLS, PANE_ROWS)
    w, h, x0, y0, chrome, border, title = window(grid, PANE_CELLS, PANE_ROWS, "agents pane")
    comp = Composer(grid)

    def scene(t):
        return title + rows_to_items(grid, x0, y0, frames[min(len(frames) - 1, int(t * 1000 // tick))])

    body = comp.animate(scene, round(len(frames) * tick / 1000, 1))
    write("demo-pane.svg", w, h, "The fern Agents pane: the big green gardener tends his fern while a crew of little gardeners, one for each agent and each in its own color, walk in and help him grow it on the same ground, each with a track over the scene that opens on a spinning coil, fills a milestone at a time and ends in a check when its agent is done or a cross when it wilts, then they stretch, wave and walk off", comp, chrome, body, border)
    return comp, scene, (w, h, chrome, border)


# The band under the prompt: the coil and a new silly word every five seconds, the context bar filling from frond
# to crozier to ember and a dot for each running agent, then the turn ends and the band settles on an idle phrase.
# The prompt spinner draws nothing, since the band carries it. The clock runs at double speed so the loop stays short.
def spinner():
    grid = Grid(14, 19)
    cols = 80
    w, h, x0, y0, chrome, border, title = window(grid, cols, 6, "claude  ~/countdown")
    comp = Composer(grid)
    picks = [word("working", x) for x in ["photosynthesizing", "mossing about", "composting thoughts",
                                          "lichen-licking", "slug-sledding", "mushroom-whispering"]]
    end_word = word("turnEnd", "garden tended")
    idle = word("idle", "dozing in the moss")
    slot = 2.5
    run_for = slot * len(picks)
    agents = [0, 1, 2, 3, 2, 1]

    def percent(t):
        return min(94, 12 + int(t / run_for * 84))

    def scene(t):
        rows = [[] for _ in range(6)]
        rows[0] = [gap(2), ("├⠢ ", FROND), ("edit".ljust(10), FROND), ("src/Countdown.tsx", SEC)]
        busy = t < run_for
        clock = stopwatch(t * 2000)
        if busy:
            w_ = picks[int(t // slot)]
            left = band_left("countdown", MODEL, percent(t), agents[int(t // slot)])
            right = [(SPIN, FROND), (" " + w_.ljust(20) + " " + clock, SEC)]
            right_w = 1 + 1 + 20 + 1 + len(clock)
        else:
            rows[1] = [gap(2), ("╰─", SPROUT), (EMOJI, None), (" ", None), (end_word + SEPARATOR + stopwatch(run_for * 2000), DIM)]
            left = band_left("countdown", MODEL, percent(run_for), 0)
            right = [(idle.rjust(22), DIM)]
            right_w = 22
        rows[5] = left + [gap(cols - seg_width(left) - right_w)] + right
        items = title + rows_to_items(grid, x0, y0, rows)
        # The prompt, between its quiet moss rules.
        items.append(("box", 0))
        items += rows_to_items(grid, x0, y0, [[]] * 4 + [[gap(1), (">", SEC)]])
        return items

    def drawn(t):
        return [it for it in scene(t) if it[0] != "box"]

    box_y = y0 + 3 * grid.lh - 0.705 * grid.lh + 2
    prompt = (f'<rect x="{x0 - 4.5}" y="{f2(box_y + 0.5)}" width="{f2(cols * grid.cw + 8)}" height="{f2(2 * grid.lh - 4)}" '
              f'rx="7" fill="none" stroke="{TINTS["mossDeep"]}"/>')
    body = comp.animate(drawn, run_for + 3.5)
    write("demo-spinner.svg", w, h, "The fern band under the prompt: a braille context bar filling from green to tan to ember, a dot for each running agent, a braille coil and a new silly word every five seconds, then an idle phrase when the turn ends", comp, chrome + prompt, body, border)
    return comp, drawn, (w, h, chrome + prompt, border)


# The empty pane: the garden fills it, a pod already swelling on a frond. The gardener makes tea and looks up at
# the pod, then the pod falls and pops open into the orange buddy, they hug and it waves bye-bye and walks off.
# Played from the mod's own garden module, with each rest cut to REST_CAP seconds so the loop stays short.
REST_CAP = 1.5
GARDEN_PLAN = ("tea", "peek", "buddy")
POD_STAGE = 4


def empty():
    grid = Grid(15, 20)
    cells, height = 50, 36
    w, h, x0, y0, chrome, border, title = window(grid, cells, height, "agents pane")
    comp = Composer(grid)
    caption = word("idle", "napping in the shade")
    frames = garden(cells, height, 3, 0, caption, GARDEN_PLAN, POD_STAGE)
    starts, total = [], 0.0
    for ms, _ in frames:
        starts.append(total)
        total += min(ms / 1000, REST_CAP)

    def scene(t):
        art = frames[max(i for i, at in enumerate(starts) if at <= t + 1e-9)][1]
        return title + rows_to_items(grid, x0, y0, empty_pane(cells, height, caption, art))

    body = comp.animate(scene, round(total, 1))
    write("demo-empty.svg", w, h, "The empty fern Agents pane: a braille garden fills it, and a round green gardener with a sprout on its head makes tea, looks up at an orange pod growing on its big fern, then the pod falls and pops open into an orange buddy just like it, they hug, and the buddy waves bye-bye and walks off", comp, chrome, body, border)
    return comp, scene, (w, h, chrome, border)


# A short transcript: your message in its clearing, Claude's bold header, tool calls as leaves, an agent growing
# from the small gardener with its coil, and the turn closing on a fern.
def transcript():
    grid = Grid(14, 19)
    cols = 70
    nrows = 14
    w, h, x0, y0, chrome, border, title = window(grid, cols, nrows, "claude  ~/countdown")
    comp = Composer(grid)
    you = "restyle the countdown and keep its tests green"
    end_word = word("turnEnd", "fully fronded")
    YOU_B, CLAUDE_B, TIP_B = (SPROUT, 700), (FROND, 700), (FROND, 700)

    def call(leaf, label, arg, color=FROND, note="", tail=None):
        # The gardener is two cells wide, so its label gives up one and the argument stays in line.
        row = [gap(2), ("├", color), (leaf, FROND if leaf == GARDENER else color),
               (" " + label.ljust(10 - (width(leaf) - 1)), color), (arg, SEC)]
        if note:
            row.append(("  " + note, DIM))
        if tail:
            row += tail
        return row

    def scene(t):
        rows = [[] for _ in range(nrows)]
        items = []
        if t >= 0.4:
            for r in (1, 2):
                items.append(ground(grid, x0, y0, r, 0, cols, CLEARING))
            rows[1] = [("▎ ", SPROUT), ("you", YOU_B)]
            rows[2] = [("▎ ", SPROUT), (you, TEXT)]
        if t >= 1.4:
            rows[4] = [(GARDENER + " ", TIP_B), ("claude", CLAUDE_B), (SEPARATOR + MODEL, DIM)]
            rows[5] = [gap(2), ("Reading the countdown first.", TEXT)]
        if t >= 2.2:
            rows[6] = call("⠔", "read", "src/Countdown.tsx", tail=[(" …", DIM)] if t < 2.7 else None)
        if t >= 2.9:
            rows[7] = call("⠢", "grep", "tick", tail=[(" …", DIM)] if t < 3.3 else None)
        if t >= 3.5:
            rows[8] = call("⠔", "bash", "npm test -- countdown", FROND if t < 4.1 else EMBER,
                           tail=[(" …", DIM)] if t < 4.1 else [("  ✗ wilted", EMBER)])
        if t >= 4.8:
            rows[10] = [gap(2), ("Two tests wilt on the tick. An implementer takes it from here.", TEXT)]
        if t >= 5.6:
            running = t < 9.4
            rows[11] = call(GARDENER, "agent", "implementer" + SEPARATOR + "opus", note="Restyle the countdown",
                            tail=[(" ", None), (SPIN, FROND)] if running else None)
        if t >= 9.6:
            rows[12] = [gap(2), ("╰─", SPROUT), (EMOJI, None), (" ", None), (end_word + SEPARATOR + "00:42", DIM)]
        return title + items + rows_to_items(grid, x0, y0, rows)

    body = comp.animate(scene, 13.0)
    write("demo-transcript.svg", w, h, "A fern transcript: your message in a moss clearing, the bold claude header, tool calls as braille leaves, an agent growing from the small gardener and the turn closing on a fern", comp, chrome, body, border)
    return comp, scene, (w, h, chrome, border)


if __name__ == "__main__":
    hero()
    spinner()
    empty()
    transcript()
