import os
from fontTools.ttLib import TTFont
from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.transformPen import TransformPen
from brand import f2, GARDENER
# Geist Mono's .otf files. Set FERN_FONTS to the folder that holds them, the user font folder on macOS by default.
FD=os.environ.get("FERN_FONTS") or os.path.expanduser("~/Library/Fonts")
FONTS={700:"GeistMono-Bold.otf",400:"GeistMono-Regular.otf",500:"GeistMono-Medium.otf",600:"GeistMono-SemiBold.otf",300:"GeistMono-Light.otf"}
_cache={}
def font(w):
    if w not in _cache:
        t=TTFont(f"{FD}/{FONTS[w]}"); _cache[w]=(t.getGlyphSet(),t.getBestCmap())
    return _cache[w]
ADV=0.6
EMOJI="🌿"
def cells(ch): return 2 if ch==EMOJI else 1
def width(s): return sum(cells(ch) for ch in s)
BOX="│├└─┬┴╶╭╮╰╯╱╲"
# A heart pointing down in a unit box: the body of the fleurons.
HEART=("M.5 .96C.16 .7 0 .5 0 .3C0 .12 .14 0 .3 0C.4 0 .47 .06 .5 .15"
       "C.53 .06 .6 0 .7 0C.86 0 1 .12 1 .3C1 .5 .84 .7 .5 .96Z")
BRAILLE_POS={1:(0,0),2:(0,1),3:(0,2),4:(1,0),5:(1,1),6:(1,2),7:(0,3),8:(1,3)}

class Canvas:
    """Collects glyph outlines per fill color so each color is one path."""
    def __init__(self,lh=None):
        self.paths={}; self.extra=[]; self.under=[]; self.lines={}; self.curves={}
        if lh: self.lh=lh
    def _add(self,color,d): self.paths.setdefault(color,[]).append(d)
    def glyph(self,ch,x,y,size,color,weight=400):
        gs,cmap=font(weight); name=cmap.get(ord(ch))
        if name is None: raise ValueError(f"missing glyph {ch!r}")
        k=size/1000
        pen=SVGPathPen(gs,ntos=lambda v: f2(v))
        gs[name].draw(TransformPen(pen,(k,0,0,-k,x,y)))
        d=pen.getCommands()
        if d: self._add(color,d)
    def text(self,s,x,y,size,color,weight=400,track=0):
        """Draws `s` from cell `x`. The emoji takes two cells, as every terminal Fern targets draws it."""
        cw=size*ADV+track; col=0
        for ch in s:
            cx=x+col*cw; col+=cells(ch)
            if ch==" ": continue
            o=ord(ch)
            if 0x2800<=o<=0x28FF: self.braille(o-0x2800,cx,y,size,color)
            elif ch=="✓": self.check(cx,y,size,color)
            elif ch=="✗": self.cross(cx,y,size,color)
            elif ch in BOX: self.box(ch,cx,y,size,color)
            elif ch in "❦❧": self.fleuron(ch,cx,y,size,color)
            elif ch=="▎": self.gutter(cx,y,size,color)
            elif ch==EMOJI: self.emoji(cx,y,size)
            else: self.glyph(ch,cx,y,size,color,weight)
        return x+col*cw
    def gutter(self,x,y,size,color):
        """▎ as a terminal draws a block element: a quarter of the cell wide, the full cell tall, so it joins."""
        cw=size*ADV; lh=getattr(self,"lh",size*1.5714); top=y-0.705*lh
        self._add(color,f"M{f2(x)} {f2(top)}h{f2(cw/4)}v{f2(lh)}h{f2(-cw/4)}Z")
    def emoji(self,x,y,size):
        """🌿 in the viewer's own emoji font, centered in its two cells. It brings its own colors."""
        cw=size*ADV
        self.extra.append(f'<text x="{f2(x+cw)}" y="{f2(y)}" font-size="{f2(size*1.02)}" text-anchor="middle" '
                          f'font-family="Apple Color Emoji,Segoe UI Emoji,Noto Color Emoji,sans-serif">{EMOJI}</text>')
    def braille(self,bits,x,y,size,color):
        """Braille the way Ghostty draws it: a 2 by 4 grid spread evenly over the whole cell, so dots in
        neighbouring cells and rows sit on one lattice and shapes run across them."""
        cw=size*ADV; lh=getattr(self,"lh",size*1.5714)
        top=y-0.705*lh; dx=cw/2; dy=lh/4; r=min(dx,dy)*0.42
        for dot,(c,rw) in BRAILLE_POS.items():
            if bits>>(dot-1)&1:
                cx=x+(c+0.5)*dx; cy=top+(rw+0.5)*dy
                self._add(color,f"M{f2(cx-r)} {f2(cy)}a{f2(r)} {f2(r)} 0 1 0 {f2(2*r)} 0a{f2(r)} {f2(r)} 0 1 0 {f2(-2*r)} 0Z")
    def box(self,ch,x,y,size,color):
        """Box drawing the way a terminal draws it: lines that run to the cell edges, so rows join up."""
        cw=size*ADV; lh=getattr(self,"lh",size*1.5714)
        top=y-0.705*lh; bot=top+lh; mid=top+lh/2; cx=x+cw/2; r=cw/2
        T,B,M,C,L,R=f2(top),f2(bot),f2(mid),f2(cx),f2(x),f2(x+cw)
        straight={"│":f"M{C} {T}V{B}","├":f"M{C} {T}V{B}M{C} {M}H{R}","└":f"M{C} {T}V{M}H{R}",
                  "─":f"M{L} {M}H{R}","┬":f"M{L} {M}H{R}M{C} {M}V{B}","┴":f"M{L} {M}H{R}M{C} {T}V{M}",
                  "╶":f"M{C} {M}H{R}"}
        rr=f2(r)
        curved={"╭":f"M{R} {M}H{f2(cx+r)}A{rr} {rr} 0 0 0 {C} {f2(mid+r)}V{B}",
                "╮":f"M{L} {M}H{f2(cx-r)}A{rr} {rr} 0 0 1 {C} {f2(mid+r)}V{B}",
                "╰":f"M{C} {T}V{f2(mid-r)}A{rr} {rr} 0 0 0 {f2(cx+r)} {M}H{R}",
                "╯":f"M{C} {T}V{f2(mid-r)}A{rr} {rr} 0 0 1 {f2(cx-r)} {M}H{L}",
                "╱":f"M{L} {B}L{R} {T}","╲":f"M{L} {T}L{R} {B}"}
        if ch in straight: self.lines.setdefault(color,[]).append(straight[ch])
        else: self.curves.setdefault(color,[]).append(curved[ch])
    def fleuron(self,ch,x,y,size,color):
        """❦ a floral heart, ❧ the same heart turned on its side, each with a curled stem.
        Drawn on a grid where 100 is the font size and the cell is 60 wide, baseline at 75."""
        if ch=="❦": heart=(29,52,46,-22); stem="M26 33C22 16 39 2 51 10C58 16 52 27 44 23"
        else: heart=(37,42,46,-90); stem="M18 42C5 40 -1 56 6 64C11 69 20 64 16 57"
        cx,cy,s,a=heart
        g=f"translate({f2(x)} {f2(y-0.75*size)}) scale({f2(size/100)})"
        body=f'<path transform="translate({cx} {cy}) rotate({a}) scale({s}) translate(-.5 -.5)" d="{HEART}"/>'
        self.extra.append(f'<g transform="{g}" fill="{color}">{body}<path d="{stem}" fill="none" stroke="{color}" '
                          f'stroke-width="6.5" stroke-linecap="round"/></g>')
    def stroke(self,d,color,w):
        self.extra.append(f'<path d="{d}" fill="none" stroke="{color}" stroke-width="{f2(w)}" stroke-linecap="round" stroke-linejoin="round"/>')
    def check(self,x,y,size,color):
        cw=size*ADV
        self.stroke(f"M{f2(x+cw*0.12)} {f2(y-size*0.33)}L{f2(x+cw*0.4)} {f2(y-size*0.07)}L{f2(x+cw*0.9)} {f2(y-size*0.64)}",color,size*0.105)
    def cross(self,x,y,size,color):
        cw=size*ADV; a=x+cw*0.2; b=x+cw*0.8; t=y-size*0.58; u=y-size*0.1
        self.stroke(f"M{f2(a)} {f2(t)}L{f2(b)} {f2(u)}M{f2(b)} {f2(t)}L{f2(a)} {f2(u)}",color,size*0.105)
    def svg(self):
        out=[f'<path fill="{c}" d="{"".join(ds)}"/>' for c,ds in self.paths.items()]
        lines=[f'<path d="{"".join(ds)}" fill="none" stroke="{c}" stroke-width="1.1" shape-rendering="crispEdges"/>' for c,ds in self.lines.items()]
        lines+=[f'<path d="{"".join(ds)}" fill="none" stroke="{c}" stroke-width="1.1" stroke-linecap="square"/>' for c,ds in self.curves.items()]
        return "".join(self.under)+"".join(lines)+"".join(out)+"".join(self.extra)
    def rect(self,x,y,w,h,color,rx=0,opacity=None):
        o=f' fill-opacity="{opacity}"' if opacity is not None else ""
        self.under.append(f'<rect x="{f2(x)}" y="{f2(y)}" width="{f2(w)}" height="{f2(h)}" rx="{f2(rx)}" fill="{color}"{o}/>')
    def frond(self,x,y,size,reached,total,cells,colors):
        """The pane's frond bar over two rows, as frondBar draws it: the pinnae that rise on the row above
        `y`, then `⠒⠚⠒⢖⠚@⠒⠒⠒ 2/5` on the row at `y`. Returns the end of the lower row."""
        above,lower=frond_bar(reached,total,cells)
        cw=size*ADV; lh=getattr(self,"lh",size*1.5714)
        self.text(" "+above,x,y-lh,size,colors["leaf"])
        for part,key in lower:
            x=self.text(part,x,y,size,colors[key])
        return x

# The frond's shape in braille dots, as fern/hooks/register.tsx has it.
FROND_SHAPE={"rachis":5,"spacing":3,"longest":3}
DOT_BITS=[[0x01,0x02,0x04,0x40],[0x08,0x10,0x20,0x80]]

def braille_row(dots,cells,row):
    out=""
    for cell in range(cells):
        bits=0
        for column in range(2):
            for dot in range(4):
                if (cell*2+column,row*4+dot) in dots: bits|=DOT_BITS[column][dot]
        out+=chr(0x2800+bits)
    return out

def js_round(v): return int(v+0.5) if v>=0 else -int(-v+0.5)

def frond_bar(reached,total,cells):
    """A port of frondBar: (the row of rising pinnae, the lower row as [(text, part)])."""
    count=f" {reached}/{total}"
    inside=max(2,cells-1-len(count))
    is_open=total>0 and reached>=total
    grown=inside-2 if is_open else (0 if total==0 else js_round(reached/total*(inside-2)))
    width=grown*2; rachis=FROND_SHAPE["rachis"]
    dots={(x,rachis) for x in range(width)}
    i=0; base=0
    while base<width-1:
        length=1+js_round((FROND_SHAPE["longest"]-1)*(1-base/width))
        side=-1 if i%2==0 else 1
        for k in range(1,length+1):
            if base+k<width: dots.add((base+k,rachis+side*k))
        i+=1; base+=FROND_SHAPE["spacing"]
    lower=[("⠒","stem"),(braille_row(dots,grown,1),"leaf"),("❦" if is_open else GARDENER,"open" if is_open else "tip"),
           ("⠒"*(inside-grown-2),"stem"),(count,"count")]
    return braille_row(dots,grown,0),lower
