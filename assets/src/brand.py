import math
import os, re

# Every color comes from the mod's own tokens, read from fern/hooks/tokens.ts at build time.
_TOKENS_TS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "fern", "hooks", "tokens.ts")
with open(_TOKENS_TS, encoding="utf-8") as _f:
    _src = _f.read()
TOKENS = {name: hex_.upper() for name, hex_ in re.findall(r"export const (\w+): Tone = \{ hex: '(#[0-9a-fA-F]{6})'", _src)}
TINTS = {name: hex_.upper() for name, hex_ in re.findall(r"(\w+): '(#[0-9a-fA-F]{6})'", re.search(r"export const TINTS = \{(.*?)\}", _src, re.S).group(1))}
FROND, SPROUT, MOSS, CROZIER = TOKENS["FROND"], TOKENS["SPROUT"], TOKENS["MOSS"], TOKENS["CROZIER"]
BG, TEXT, SEC, DIM, LINE = TOKENS["BACKGROUND"], TOKENS["TEXT"], TOKENS["SECONDARY"], TOKENS["DIM"], TOKENS["LINE"]
EMBER, CLEARING, BUDDY = TOKENS["EMBER"], TOKENS["CLEARING"], TOKENS["BUDDY"]
# The small gardener the mod draws at a frond's growing tip and in front of its names, two braille cells.
GARDENER = re.search(r"export const TIP = '([^']*)'", _src).group(1)


def mix(a, b, t):
    """`a` moved a share `t` of the way toward `b`, for the few grounds the tokens do not name."""
    pa = [int(a[i:i + 2], 16) for i in (1, 3, 5)]
    pb = [int(b[i:i + 2], 16) for i in (1, 3, 5)]
    return "#" + "".join(f"{round(x + (y - x) * t):02X}" for x, y in zip(pa, pb))


# The light page: a sprout wash, so even the light theme stays green.
PAPER = mix(SPROUT, "#FFFFFF", 0.8)
SW=7  # shared stroke weight

def f2(v): 
    s=f"{v:.2f}".rstrip('0').rstrip('.')
    return "0" if s=="-0" else s

def leaf(bx,by,ang,length,width):
    a=math.radians(ang); tx=bx+length*math.cos(a); ty=by+length*math.sin(a)
    mx=(bx+tx)/2; my=(by+ty)/2; nx=-math.sin(a); ny=math.cos(a)
    c1=(mx+nx*width, my+ny*width); c2=(mx-nx*width, my-ny*width)
    return (f"M{f2(bx)} {f2(by)}Q{f2(c1[0])} {f2(c1[1])} {f2(tx)} {f2(ty)}"
            f"Q{f2(c2[0])} {f2(c2[1])} {f2(bx)} {f2(by)}Z")

# fiddlehead: a stem that rises and curls clockwise in four shrinking quarter turns
CURL="M26 53.5V25.5A14 14 0 0 1 40 11.5A10 10 0 0 1 50 21.5A7 7 0 0 1 43 28.5A4.5 4.5 0 0 1 39.82 27.18"
# three leaflets stepping up the stem, each smaller than the last
LEAVES=leaf(26,49,-155,18,5)+leaf(26,40.5,-152,14,4.2)+leaf(26,33,-150,10,3.3)

# the crozier: a tan bud at the heart of the curl, the tan of the fern's curled tips in the mod
TIP=(39.82, 27.18, 4.3)

def mark_g(color, transform="", tip=CROZIER):
    t=f' transform="{transform}"' if transform else ""
    bud=f'<circle cx="{TIP[0]}" cy="{TIP[1]}" r="{TIP[2]}" fill="{tip}"/>' if tip else ""
    return (f'<g{t}><path d="{CURL}" fill="none" stroke="{color}" stroke-width="{SW}" '
            f'stroke-linecap="round" stroke-linejoin="round"/><path d="{LEAVES}" fill="{color}"/>{bud}</g>')

# geometric monoline lowercase, baseline B, x-height H, same stroke as the mark
B=53.5; H=28
def letters(x):
    r=H/2
    f=x;  fx=f
    d_f=(f"M{f2(fx)} {f2(B)}V{f2(B-H-4)}A10 10 0 0 1 {f2(fx+10)} {f2(B-H-14)}H{f2(fx+13)}"
         f"M{f2(fx-8)} {f2(B-H)}H{f2(fx+8)}")
    ecx=fx+36; ecy=B-r
    ang=math.radians(42)
    d_e=(f"M{f2(ecx-r)} {f2(ecy)}H{f2(ecx+r)}A{f2(r)} {f2(r)} 0 1 0 "
         f"{f2(ecx+r*math.cos(ang))} {f2(ecy+r*math.sin(ang))}")
    rx=ecx+r+15
    d_r=f"M{f2(rx)} {f2(B)}V{f2(B-H+13)}A13 13 0 0 1 {f2(rx+13)} {f2(B-H)}H{f2(rx+15)}"
    nx=rx+28
    d_n=f"M{f2(nx)} {f2(B)}V{f2(B-H)}M{f2(nx)} {f2(B-H+r)}A{f2(r)} {f2(r)} 0 0 1 {f2(nx+2*r)} {f2(B-H+r)}V{f2(B)}"
    return d_f+d_e+d_r+d_n, nx+2*r

def word_g(color, x):
    d,end=letters(x)
    return (f'<path d="{d}" fill="none" stroke="{color}" stroke-width="{SW}" '
            f'stroke-linecap="round" stroke-linejoin="round"/>'), end
