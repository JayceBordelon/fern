import os, sys; sys.path.insert(0,os.path.dirname(os.path.abspath(__file__)))
from brand import *
OUT=sys.argv[1]
def w(name,s): open(f"{OUT}/{name}","w").write(s+"\n")
w("heldout-mark.svg", f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="512" height="512" role="img" aria-label="heldout"><title>heldout</title>{mark_g(FROND,f"translate({f2(32-CENTER[0])} {f2(32-CENTER[1])})")}</svg>')
icon=(f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="512" height="512" role="img" aria-label="heldout"><title>heldout</title>'
 f'<defs><radialGradient id="glow" cx="0.42" cy="0.4" r="0.62"><stop offset="0" stop-color="{MOSS}" stop-opacity="0.55"/><stop offset="1" stop-color="{MOSS}" stop-opacity="0"/></radialGradient></defs>'
 f'<rect width="64" height="64" rx="14" fill="{BG}"/><rect width="64" height="64" rx="14" fill="url(#glow)"/>'
 f'<rect x="0.5" y="0.5" width="63" height="63" rx="13.5" fill="none" stroke="{LINE}"/>'
 f'{mark_g(FROND,f"translate(32 32) scale(0.74) translate({f2(-CENTER[0])} {f2(-CENTER[1])})")}</svg>')
w("heldout-mark-dark.svg", icon)
x0=55.5
for variant,(mc,tc) in {"dark":(FROND,FROND),"light":(MOSS,BG)}.items():
    g,end=word_g(tc,x0)
    W=end+SW/2+6
    w(f"heldout-wordmark-{variant}.svg", f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="4 0 {f2(W-4)} 64" width="{f2((W-4)*4)}" height="256" role="img" aria-label="heldout"><title>heldout</title>{mark_g(mc)}{g}</svg>')
g,end=word_g("var(--word)",x0)
W=end+SW/2+6
style=(f'<style>:root{{--mark:{MOSS}}}:root{{--word:{BG}}}'
       f'@media (prefers-color-scheme:dark){{:root{{--mark:{FROND}}}:root{{--word:{FROND}}}}}'
       '.m path{stroke:var(--mark)}.m path+path{fill:var(--mark)}.m path+path{stroke:none}.w path{stroke:var(--word)}</style>')
mg=mark_g(MOSS).replace('<g>','<g class="m">',1)
w("heldout-wordmark.svg", f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="4 0 {f2(W-4)} 64" width="{f2((W-4)*4)}" height="256" role="img" aria-label="heldout"><title>heldout</title>{style}{mg}<g class="w">{g.replace(chr(34)+"var(--word)"+chr(34),chr(34)+BG+chr(34))}</g></svg>')
