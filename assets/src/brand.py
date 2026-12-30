import json
import math
import os

_PALETTE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "cli", "assets", "palette.json")
with open(_PALETTE, encoding="utf-8") as _f:
    TOKENS = {name.upper(): tone["hex"].upper() for name, tone in json.load(_f)["tones"].items()}
FROND, SPROUT, MOSS, CROZIER = TOKENS["FROND"], TOKENS["SPROUT"], TOKENS["MOSS"], TOKENS["CROZIER"]
BG, TEXT, SEC, DIM, LINE = TOKENS["BACKGROUND"], TOKENS["TEXT"], TOKENS["SECONDARY"], TOKENS["DIM"], TOKENS["LINE"]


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

# The heldout is the f of "heldout". A fiddlehead rises and curls clockwise into the hook of the letter.
CURL="M24 53.5V21A12.5 12.5 0 0 1 36.5 8.5A8.5 8.5 0 0 1 45 17A5 5 0 0 1 40 21.2"
# A pair of leaves is its crossbar. Two smaller ones climb the stem below.
LEAVES=leaf(24,31.5,-163,17,9)+leaf(24,31.5,0,16.5,8.2)+leaf(24,41.5,-158,14,7.4)+leaf(24,50.5,-157,11.8,6.3)

# The crozier is the tan bud at the center of the curl.
TIP=(40, 21.2, 4.4)
# The middle of the drawing, for icons and avatars.
CENTER=(28.2, 31)

def mark_g(color, transform="", tip=CROZIER):
    t=f' transform="{transform}"' if transform else ""
    bud=f'<circle cx="{TIP[0]}" cy="{TIP[1]}" r="{TIP[2]}" fill="{tip}"/>' if tip else ""
    return (f'<g{t}><path d="{CURL}" fill="none" stroke="{color}" stroke-width="{SW}" '
            f'stroke-linecap="round" stroke-linejoin="round"/><path d="{LEAVES}" fill="{color}"/>{bud}</g>')

# geometric monoline lowercase, baseline B, x-height H, same stroke as the mark. The mark is the f.
B=53.5; H=28
def letters(x):
    r=H/2
    ecx=x+r; ecy=B-r
    ang=math.radians(42)
    d_e=(f"M{f2(ecx-r)} {f2(ecy)}H{f2(ecx+r)}A{f2(r)} {f2(r)} 0 1 0 "
         f"{f2(ecx+r*math.cos(ang))} {f2(ecy+r*math.sin(ang))}")
    rx=ecx+r+15
    d_r=f"M{f2(rx)} {f2(B)}V{f2(B-H+13)}A13 13 0 0 1 {f2(rx+13)} {f2(B-H)}H{f2(rx+15)}"
    nx=rx+28
    d_n=f"M{f2(nx)} {f2(B)}V{f2(B-H)}M{f2(nx)} {f2(B-H+r)}A{f2(r)} {f2(r)} 0 0 1 {f2(nx+2*r)} {f2(B-H+r)}V{f2(B)}"
    return d_e+d_r+d_n, nx+2*r

def word_g(color, x):
    d,end=letters(x)
    return (f'<path d="{d}" fill="none" stroke="{color}" stroke-width="{SW}" '
            f'stroke-linecap="round" stroke-linejoin="round"/>'), end
