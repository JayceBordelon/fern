"""Terminal scenes as SVG, still or animated.

A scene is a function from a time to what is on screen: glyphs in cells, grounds behind rows and the coil.
For an animation the scene is sampled every tick, and each thing on screen is drawn once and shown only while
it is there. Things that come and go together share one SMIL animation, so a file stays small however long the
loop runs. Each glyph is outlined once in <defs> and placed with <use>.
"""
from brand import f2, FROND
from term import Canvas, ADV, EMOJI, width
from fern_sim import COIL, SPIN

TICK = 0.1  # seconds: the coil's step, the finest change the mod makes


class Grid:
    """Cell geometry for one font size."""

    def __init__(self, size, lh):
        self.size, self.lh, self.cw = size, lh, size * ADV

    def x(self, x0, col):
        return x0 + col * self.cw


def rows_to_items(grid, x0, y0, rows):
    """Segment rows, as fern_sim builds them, to items placed on the grid. A tone is a color, a
    (color, weight) pair, or None for blank space and the emoji."""
    items = []
    for r, segs in enumerate(rows):
        y = y0 + r * grid.lh
        col = 0
        for text, tone in segs:
            color, weight = (tone if isinstance(tone, tuple) else (tone, 400))
            if text == SPIN:
                items.append(("coil", round(grid.x(x0, col), 2), round(y, 2), color))
                col += 1
                continue
            for ch in text:
                if ch != " " and ch != "⠀" and (color is not None or ch == EMOJI):
                    items.append(("g", round(grid.x(x0, col), 2), round(y, 2), ch, color, weight))
                col += width(ch)
    return items


def ground(grid, x0, y0, row, col0, cols, color):
    """A row's ground, as a terminal paints a cell background: the full cell height."""
    top = y0 + row * grid.lh - 0.705 * grid.lh
    return ("rect", round(grid.x(x0, col0), 2), round(top, 2), round(cols * grid.cw, 2), round(grid.lh, 2), color)


class Composer:
    def __init__(self, grid):
        self.grid = grid
        self.defs = {}

    def glyph_id(self, ch, weight):
        key = (ch, weight)
        if key not in self.defs:
            c = Canvas(lh=self.grid.lh)
            c.text(ch, 0, 0, self.grid.size, "currentColor", weight)
            self.defs[key] = (f"g{len(self.defs)}", c.svg())
        return self.defs[key][0]

    def draw(self, item, still_coil="⢸"):
        kind = item[0]
        if kind == "rect":
            _, x, y, w, h, color = item
            return f'<rect x="{f2(x)}" y="{f2(y)}" width="{f2(w)}" height="{f2(h)}" fill="{color}"/>'
        if kind == "g":
            _, x, y, ch, color, weight = item
            colored = "" if color is None else f' color="{color}"'
            return f'<use href="#{self.glyph_id(ch, weight)}" x="{f2(x)}" y="{f2(y)}"{colored}/>'
        if kind == "coil":
            _, x, y, color = item
            if still_coil is not None:
                return f'<use href="#{self.glyph_id(still_coil, 400)}" x="{f2(x)}" y="{f2(y)}" color="{color}"/>'
            n = len(COIL)
            out = [f'<g color="{color}">']
            for i, ch in enumerate(COIL):
                vals, keys = discrete([j == i for j in range(n)])
                out.append(f'<use href="#{self.glyph_id(ch, 400)}" x="{f2(x)}" y="{f2(y)}" opacity="{1 if i == 0 else 0}">'
                           f'<animate attributeName="opacity" values="{vals}" keyTimes="{keys}" dur="{f2(n * TICK)}s" '
                           f'calcMode="discrete" repeatCount="indefinite"/></use>')
            out.append("</g>")
            return "".join(out)
        raise ValueError(kind)

    def defs_svg(self):
        return "<defs>" + "".join(f'<g id="{gid}">{body}</g>' for gid, body in self.defs.values()) + "</defs>"

    def still(self, items):
        """One frame, nothing moving. Grounds first, then glyphs."""
        ordered = sorted(items, key=lambda it: it[0] != "rect")
        return "".join(self.draw(it) for it in ordered)

    def animate(self, scene, duration):
        """Sample `scene(t)` every tick over `duration` seconds and draw each item once, shown while present."""
        steps = int(round(duration / TICK))
        presence = {}
        for s in range(steps):
            for it in set(scene(s * TICK)):
                presence.setdefault(it, [False] * steps)[s] = True
        groups = {}
        for it, bits in presence.items():
            groups.setdefault(tuple(bits), []).append(it)
        out = []
        for bits, items in sorted(groups.items(), key=lambda kv: (not all(kv[0]), kv[0].index(True))):
            items.sort(key=lambda it: it[0] != "rect")
            body = "".join(self.draw(it, still_coil=None) for it in items)
            if all(bits):
                out.append(body)
                continue
            vals, keys = discrete(list(bits))
            out.append(f'<g opacity="{1 if bits[0] else 0}"><animate attributeName="opacity" values="{vals}" '
                       f'keyTimes="{keys}" dur="{f2(duration)}s" calcMode="discrete" repeatCount="indefinite"/>{body}</g>')
        # Grounds go under everything else.
        out.sort(key=lambda g: 0 if "<rect" in g[:200] and "<use" not in g else 1)
        return "".join(out)


def discrete(bits):
    """values and keyTimes for a discrete opacity animation from one on or off per tick."""
    n = len(bits)
    vals, keys = [], []
    prev = None
    for i, b in enumerate(bits):
        if b != prev:
            vals.append("1" if b else "0")
            keys.append(f"{i / n:.4f}".rstrip("0") if i else "0")
            prev = b
    return ";".join(vals), ";".join(keys)
