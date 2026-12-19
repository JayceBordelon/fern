"""The README's animated demo, drawn from Fern's own frames.

    uv run --with fonttools python build_demo.py ..

writes demo-pane.svg into the folder given.
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from brand import *
from term import width
from fern_sim import pane
from scene import Grid, Composer, rows_to_items

OUT = sys.argv[1]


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


# The hero: the garden pane through a whole run, drawn frame by frame by Fern's own paneLines. The big gardener
# tends his fern, then a friend comes for each agent that starts, each in its own color, and helps him grow it on
# the same ground while its track over the scene opens on a coil and fills a milestone at a time. A crowd fills the
# scene to eight with a +n for the rest, a wilted friend's track ends in a cross, the others finish with a check,
# stretch, wave and walk off, and the garden opens out.
PANE_CELLS, PANE_ROWS = 44, 38


def hero():
    grid = Grid(15, 20)
    tick, frames = pane(PANE_CELLS, PANE_ROWS)
    w, h, x0, y0, chrome, border, title = window(grid, PANE_CELLS, PANE_ROWS, "fern garden")
    comp = Composer(grid)

    def scene(t):
        return title + rows_to_items(grid, x0, y0, frames[min(len(frames) - 1, int(t * 1000 // tick))])

    body = comp.animate(scene, round(len(frames) * tick / 1000, 1))
    write("demo-pane.svg", w, h, "The fern garden pane: the big green gardener tends his fern while a crew of little gardeners, one for each agent and each in its own color, walk in and help him grow it on the same ground, each with a track over the scene that opens on a spinning coil, fills a milestone at a time and ends in a check when its agent is done or a cross when it wilts, then they stretch, wave and walk off", comp, chrome, body, border)
    return comp, scene, (w, h, chrome, border)


if __name__ == "__main__":
    hero()
