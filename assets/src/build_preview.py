"""A still of a whole session in the fern look: the transcript on the left, the Agents pane on the right, the
prompt and the band under them. Every row is built the way the mod builds it.

    uv run --with fonttools python build_preview.py ..
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from brand import *
from term import EMOJI, width
from fern_sim import pane_lines, band_left, seg_width, SPIN, SEPARATOR, gap
from scene import Grid, Composer, rows_to_items, ground
import build_demo as demo

OUT = sys.argv[1]
grid = Grid(14, 19)
LEFT, PANE, ROWS = 84, 44, 20
COLS = LEFT + 2 + PANE
comp = Composer(grid)
w, h, x0, y0, chrome, border, title = demo.window(grid, COLS, ROWS + 5.4, "claude  ~/countdown")


def call(leaf, label, arg, color=FROND, note="", tail=None):
    # The gardener is two cells wide, so its label gives up one and the argument stays in line.
    row = [gap(2), ("├", color), (leaf, FROND if leaf == GARDENER else color), (" " + label.ljust(10 - (width(leaf) - 1)), color), (arg, SEC)]
    if note:
        row.append(("  " + note, DIM))
    return row + (tail or [])


left = [[] for _ in range(ROWS)]
grounds = []
left[0] = call(GARDENER, "agent", "researcher" + SEPARATOR + "haiku", note="Find the timer API")
left[1] = [gap(2), ("╰─", SPROUT), (EMOJI, None), (" ", None), (demo.word("turnEnd", "fully fronded") + SEPARATOR + "01:41", DIM)]
for r in (3, 4):
    grounds.append(ground(grid, x0, y0, r, 0, LEFT, CLEARING))
left[3] = [("▎ ", SPROUT), ("you", (SPROUT, 700))]
left[4] = [("▎ ", SPROUT), ("restyle the countdown and get its tests passing", TEXT)]
left[6] = [(GARDENER + " ", (FROND, 700)), ("claude", (FROND, 700)), (SEPARATOR + demo.MODEL, DIM)]
left[7] = [gap(2), ("I will read the component and run its tests first.", TEXT)]
left[8] = call("⠔", "read", "src/Countdown.tsx")
left[9] = call("⠢", "grep", "tick")
left[10] = call("⠔", "read", "src/Countdown.test.tsx")
left[11] = call("⠢", "bash", "npm test -- countdown", EMBER, tail=[("  ✗ wilted", EMBER)])
left[13] = [gap(2), ("Two tests wilt on the tick. Two agents take it from here.", TEXT)]
left[14] = call(GARDENER, "agent", "implementer" + SEPARATOR + "opus", note="Restyle the countdown", tail=[(" ", None), (SPIN, FROND)])
left[15] = call(GARDENER, "agent", "reviewer" + SEPARATOR + "sonnet", note="Review the diff", tail=[(" ", None), (SPIN, FROND)])
working = demo.word("working", "photosynthesizing")

names = ["Read the component", "Restyle the digits", "Fix the tick", "Run the tests", "Write it up"]
board = [
    {"type": "implementer", "model": "opus", "task": "Restyle the countdown", "start": 11000, "outcome": "running",
     "mood": demo.word("agent", "sprouting"), "plan": (3, names)},
    {"type": "reviewer", "model": "sonnet", "task": "Review the diff", "start": 34000, "outcome": "running",
     "mood": demo.word("agent", "rummaging"), "step": "read src/Countdown.tsx"},
    {"type": "researcher", "model": "haiku", "task": "", "start": 0, "finished": 92000, "outcome": "done",
     "mood": demo.word("done", "fern-tastic")},
    {"type": "explorer", "model": "opus", "task": "", "start": 0, "finished": 95000, "outcome": "failed",
     "mood": demo.word("failed", "slug-nibbled")},
]
pane = pane_lines(board, PANE, 52000, ROWS)

left_band = band_left("countdown", demo.MODEL, 34, 2)
right_w = 1 + 1 + 20 + 1 + 5
band = left_band + [gap(COLS - seg_width(left_band) - right_w), (SPIN, FROND), (" " + working.ljust(20) + " 00:52", SEC)]

px = x0 + (LEFT + 2) * grid.cw
items = title + grounds + rows_to_items(grid, x0, y0, left) + rows_to_items(grid, px, y0, pane)
items += rows_to_items(grid, x0, y0, [[]] * (ROWS + 2) + [[gap(1), (">", SEC)], band])
divider = f'<path d="M{px - grid.cw + 0.5:.1f} {y0 - 0.705 * grid.lh:.1f}V{y0 + (ROWS - 0.9) * grid.lh:.1f}" stroke="{LINE}"/>'
box_y = y0 + (ROWS + 1) * grid.lh - 0.705 * grid.lh + 2
prompt = (f'<rect x="{x0 - 4.5}" y="{box_y + 0.5:.1f}" width="{COLS * grid.cw + 8:.1f}" height="{grid.lh * 2 - 4:.1f}" '
          f'rx="7" fill="none" stroke="{TINTS["mossDeep"]}"/>')
demo.write("preview.svg", w, h, "Claude Code in a terminal with fern: your message in a moss clearing, tool calls as braille leaves, and the Agents pane growing braille fronds", comp, chrome + divider + prompt, comp.still(items), border)
