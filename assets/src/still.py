"""A PNG of an SVG, animated or not, at a moment of its loop, through headless Chrome.

    python still.py in.svg out.png [seconds] [scale]
"""
import os, re, subprocess, sys, tempfile

# Set CHROME to the browser binary when it is not the default macOS install.
CHROME = os.environ.get("CHROME") or "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"


def still(svg_path, png_path, at=0.0, scale=2):
    with open(svg_path, encoding="utf-8") as f:
        svg = f.read()
    size = re.search(r'<svg[^>]*?width="([\d.]+)" height="([\d.]+)"', svg) or re.search(r'viewBox="0 0 ([\d.]+) ([\d.]+)"', svg)
    w, h = (float(v) for v in size.groups())
    page = (f'<!doctype html><html><head><style>html,body{{margin:0;background:transparent}}svg{{display:block}}'
            f'</style></head><body>{svg}<script>const s=document.querySelector("svg");s.pauseAnimations();'
            f's.setCurrentTime({at});</script></body></html>')
    with tempfile.NamedTemporaryFile("w", suffix=".html", delete=False, encoding="utf-8") as f:
        f.write(page)
        html = f.name
    try:
        subprocess.run([CHROME, "--headless=new", "--disable-gpu", "--hide-scrollbars", "--default-background-color=00000000",
                        f"--force-device-scale-factor={scale}", f"--window-size={int(w + 0.999)},{int(h + 0.999)}",
                        f"--screenshot={os.path.abspath(png_path)}", f"file://{html}"],
                       stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True, timeout=60)
    finally:
        os.unlink(html)


if __name__ == "__main__":
    args = sys.argv[1:]
    still(args[0], args[1], float(args[2]) if len(args) > 2 else 0.0, float(args[3]) if len(args) > 3 else 2)
