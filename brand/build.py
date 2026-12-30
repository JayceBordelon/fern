# /// script
# requires-python = ">=3.12"
# dependencies = ["brotli==1.2.1", "fonttools==4.69.1", "resvg-py==0.6.0", "skia-pathops==0.9.2", "uharfbuzz==0.57.0"]
# ///
"""Makes every file of the logo of Heldout from the numbers below."""

from io import BytesIO
from itertools import accumulate, pairwise
from math import ceil
from pathlib import Path

import resvg_py
import uharfbuzz as hb
from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.transformPen import TransformPen
from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import OverlapMode, instantiateVariableFont

HERE = Path(__file__).parent

# The mark stands in a box of 16 by 16. One unit is one pixel at 16 px, so every edge is sharp at 16 px, at 32 px and on finer
# screens. The tab icon has a drawing of its own, in a box of 12 by 12 on a dark tile with round corners. It never changes its
# colors, because Safari shows the light ones on a dark tab too: https://bugs.webkit.org/show_bug.cgi?id=309949
BOX, SMALL, TILE, CORNER = 16, 12, 16, 3
# The stems of the H, its bar, and the gap between the square and the rest.
STROKES = {BOX: (5, 4, 1), SMALL: (4, 3, 1)}

# The name beside the mark, in units: the height of its capital, the space before it and the height of both together. The rest are
# its weight and the space between its letters in em. Both together are 72 units wide, so they fill whole pixels when they are
# 18, 27 or 36 px high.
CAPITAL, SPACE, HEIGHT, WEIGHT, TRACKING = 10, 5, 18, 600, -0.01

# Apple's template for a Mac icon, measured on its own apps in macOS 26.5: the image, the margin around the shape and the radius of
# its corners. The system adds the light on the edge and the shadow.
IMAGE, MARGIN, RADIUS = 1024, 100, 214.3
# The pixels of one unit of the mark on the app icon and on the link preview. 32 keeps the icon sharp at every size down to 32 px.
ICON_UNIT, PREVIEW_UNIT, PREVIEW = 32, 12, (1200, 630)

# The colors of the app, by their names in desktop/app/src/tokens.css.
THEMES = {
    "dark": {"window": "#0a0a0a", "text": "#ededed", "accent": "#5cadff"},
    "light": {"window": "#ffffff", "text": "#1a1a1a", "accent": "#1f4e96"},
}


def mark(box):
    """An H whose corner square is held out: it keeps its place, but stands apart from the rest. It comes as the
    rectangles of its body and those of the square, in a box of the given size."""
    stem, bar, gap = STROKES[box]
    side, below = box - stem, stem + gap
    body = [(0, 0, stem, box), (stem, below, side - stem, bar), (side, below, stem, box - below)]
    return body, [(side, 0, stem, stem)]


def outline(rects, right=0, down=0):
    """One path around rectangles on whole pixels, without seams between them, moved to the right and down."""
    filled = {(x + i + right, y + j + down) for x, y, w, h in rects for i in range(w) for j in range(h)}
    # The sides of the pixels that face an empty one, clockwise, from where each starts to where it ends.
    sides = {}
    for x, y in filled:
        for empty, start, end in [((x, y - 1), (x, y), (x + 1, y)), ((x + 1, y), (x + 1, y), (x + 1, y + 1)),
                                  ((x, y + 1), (x + 1, y + 1), (x, y + 1)), ((x - 1, y), (x, y + 1), (x, y))]:
            if empty not in filled:
                sides[start] = end
    path = ""
    while sides:
        points = [min(sides)]
        while points[-1] in sides:
            points.append(sides.pop(points[-1]))
        corners = [b for a, b, c in zip(points[-2:-1] + points, points, points[1:]) if (a[0] == b[0]) != (b[0] == c[0])]
        path += "M{} {}".format(*corners[0])
        path += "".join(f"H{x}" if y == before else f"V{y}" for (_, before), (x, y) in pairwise(corners)) + "Z"
    return path


def name():
    """The name as one path beside the box of the mark, with the kerning of the font, and where it ends."""
    # The packaged variable font at one weight, with every letter as a clean outline.
    font, data = TTFont(HERE / "fonts" / "geist-latin-wght-normal.woff2"), BytesIO()
    font = instantiateVariableFont(font, {"wght": WEIGHT}, overlap=OverlapMode.REMOVE)
    font.flavor = None
    font.save(data)
    glyphs, shapes, buffer = font.getGlyphSet(), font["glyf"], hb.Buffer()
    buffer.add_str("Heldout")
    buffer.guess_segment_properties()
    hb.shape(hb.Font(hb.Face(data.getvalue())), buffer)
    px, base = CAPITAL / font["OS/2"].sCapHeight, (HEIGHT + CAPITAL) / 2
    letters = [font.getGlyphName(info.codepoint) for info in buffer.glyph_infos]
    steps = [position.x_advance + TRACKING * font["head"].unitsPerEm for position in buffer.glyph_positions]
    starts = list(accumulate(steps[:-1], initial=(BOX + SPACE) / px - shapes[letters[0]].xMin))
    pen = SVGPathPen(glyphs, ntos=lambda value: f"{value:.3f}".rstrip("0").rstrip("."))
    for letter, x in zip(letters, starts):
        glyphs[letter].draw(TransformPen(pen, (px, 0, 0, -px, x * px, base)))
    return pen.getCommands(), (starts[-1] + shapes[letters[-1]].xMax) * px


def template():
    """The shape of a Mac icon, with the continuous corners that Apple draws for a radius."""
    a, b, c, d, e, f, g = (RADIUS * k for k in (1.52866483, 1.08849296, 0.86840694, 0.63149379, 0.37282383, 0.16905956, 0.07491139))
    end, path = IMAGE - 2 * MARGIN, ""
    for turn in (lambda x, y: (x, y), lambda x, y: (end - y, x), lambda x, y: (end - x, end - y), lambda x, y: (y, end - x)):
        points = [turn(*point) for point in [(0, a), (0, b), (0, c), (g, d), (f, e), (e, f), (d, g), (c, 0), (b, 0), (a, 0)]]
        start, *curves = (f"{MARGIN + x:.2f} {MARGIN + y:.2f}" for x, y in points)
        path += f"{'L' if path else 'M'}{start}" + "".join("C" + " ".join(curves[i:i + 3]) for i in (0, 3, 6))
    return path + "Z"


def shape(path, color):
    return f'<path fill="{color}" d="{path}"/>'


def two(parts, colors, right=0, down=0):
    """The mark in its two colors."""
    return "".join(shape(outline(part, right, down), colors[color]) for part, color in zip(parts, ("text", "accent")))


def svg(width, height, inside, scale=1):
    size = f'width="{width * scale:g}" height="{height * scale:g}" viewBox="0 0 {width:g} {height:g}"'
    return f'<svg xmlns="http://www.w3.org/2000/svg" {size}>{inside}</svg>\n'


def png(size, ground, inside, inner, scale):
    """An image with a drawing of the inner size in the middle of its ground, on whole pixels."""
    left, top = (round((whole - part * scale) / 2) for whole, part in zip(size, inner))
    placed = f'<g transform="translate({left} {top}) scale({scale})">{inside}</g>'
    return resvg_py.svg_to_bytes(svg_string=svg(*size, ground + placed))


def files(letters, wide):
    """Every file, by its name."""
    parts, dark, made, both = mark(BOX), THEMES["dark"], {}, {}
    for theme, colors in THEMES.items():
        both[theme] = two(parts, colors, 0, (HEIGHT - BOX) // 2) + shape(letters, colors["text"])
        made[f"mark-on-{theme}.svg"] = svg(BOX, BOX, two(parts, colors), 16)
        made[f"name-on-{theme}.svg"] = svg(ceil(wide), HEIGHT, both[theme], 4)
        icon = "app-icon.png" if theme == "dark" else "app-icon-light.png"
        made[icon] = png((IMAGE, IMAGE), shape(template(), colors["window"]), two(parts, colors), (BOX, BOX), ICON_UNIT)
        made[f"one-color-on-{theme}.svg"] = svg(BOX, BOX, shape(outline([*parts[0], *parts[1]]), colors["text"]), 16)
    edge = (TILE - SMALL) // 2
    tile = f'<rect width="{TILE}" height="{TILE}" rx="{CORNER}" fill="{dark["window"]}"/>'
    made["tab-icon.svg"] = svg(TILE, TILE, tile + two(mark(SMALL), dark, edge, edge))
    ground = f'<rect width="100%" height="100%" fill="{dark["window"]}"/>'
    made["link-preview.png"] = png(PREVIEW, ground, both["dark"], (wide, HEIGHT), PREVIEW_UNIT)
    return made


if __name__ == "__main__":
    for file, content in files(*name()).items():
        (HERE / "square" / file).write_bytes(content if isinstance(content, bytes) else content.encode())
