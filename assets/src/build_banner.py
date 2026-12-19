import os, sys; sys.path.insert(0,os.path.dirname(os.path.abspath(__file__)))
from brand import *
from term import Canvas, ADV
from scene import Grid, Composer, rows_to_items
from fern_sim import pane
import build_demo as demo
OUT=sys.argv[1]
Wd,Ht=1280,400

def card():
    """The garden pane a few seconds into the hero's run: the big gardener and two friends at work."""
    grid=Grid(14,19); cells=44
    rows=pane(cells,20,5.5)[1][0]
    w,h,x0,y0,chrome,border,title=demo.window(grid,cells,len(rows),"fern garden")
    comp=Composer(grid)
    body=comp.still(title+rows_to_items(grid,x0,y0,rows))
    return w,h,comp.defs_svg(),chrome+body+border

def banner(theme):
    dark=theme=="dark"
    bg=BG if dark else PAPER; dot=LINE if dark else mix(SPROUT,MOSS,0.25)
    mark=FROND if dark else MOSS; word=FROND if dark else BG
    tag=TEXT if dark else BG; sub=DIM
    c=Canvas()
    cw_,ch_,defs,card_svg=card()
    s=[f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {Wd} {Ht}" width="{Wd}" height="{Ht}" role="img" aria-label="fern, a terminal garden for coding agents"><title>fern</title>',
       '<defs>',defs,
       f'<pattern id="dots" width="24" height="24" patternUnits="userSpaceOnUse"><circle cx="12" cy="12" r="1.1" fill="{dot}"/></pattern>',
       f'<radialGradient id="glow" cx="0.74" cy="0.5" r="0.5"><stop offset="0" stop-color="{MOSS}" stop-opacity="{0.42 if dark else 0.16}"/><stop offset="1" stop-color="{MOSS}" stop-opacity="0"/></radialGradient>',
       f'<linearGradient id="fade" x1="0" x2="1"><stop offset="0" stop-color="#fff" stop-opacity="0"/><stop offset="0.45" stop-color="#fff" stop-opacity="0.35"/><stop offset="1" stop-color="#fff" stop-opacity="1"/></linearGradient>',
       f'<mask id="m"><rect width="{Wd}" height="{Ht}" fill="url(#fade)"/></mask>',
       '</defs>',
       f'<rect width="{Wd}" height="{Ht}" fill="{bg}"/>',
       f'<rect width="{Wd}" height="{Ht}" fill="url(#dots)" mask="url(#m)"/>',
       f'<rect width="{Wd}" height="{Ht}" fill="url(#glow)"/>']
    k=2.55; gx=92; gy=72
    g,_=word_g(word,82)
    s.append(f'<g transform="translate({gx} {gy}) scale({k})">{mark_g(mark)}{g}</g>')
    c.text("a terminal garden for coding agents",gx+4,gy+64*k+52,24,tag,400)
    x=gx+4; y=gy+64*k+86
    for i,item in enumerate(["a garden pane","a friend per worker","any model"]):
        if i: x=c.text(" · ",x,y,16,sub)
        x=c.text(item,x,y,16,sub)
    s.append(c.svg())
    s.append(f'<g transform="translate({Wd-88-cw_} {round((Ht-ch_)/2)})">{card_svg}</g>')
    s.append("</svg>")
    return "".join(s)
open(f"{OUT}/banner.svg","w").write(banner("dark")+"\n")
open(f"{OUT}/banner-light.svg","w").write(banner("light")+"\n")
