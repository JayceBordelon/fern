"""The garden pane through a run, drawn by the Rust viewer, so the demos show its real frames."""
import json, os, subprocess
from brand import SEC, TOKENS

# Every token by its name in cli/assets/palette.json, the crew's colors among them.
TONES = {**{name.lower(): hex_ for name, hex_ in TOKENS.items()}, "secondary": SEC, None: None}


def pane(columns, rows, at=None):
    """The garden pane through a run: (tick in ms, [rows of (text, tone) runs]), every frame of the run, or with
    `at` seconds only the frame at that moment."""
    here = os.path.dirname(os.path.abspath(__file__))
    args = [str(columns), str(rows)] + ([] if at is None else [str(at)])
    out = subprocess.run(["cargo", "run", "--quiet", "--release", "--locked", "--features", "art", "--example", "pane_frames", "--"] + args, check=True, capture_output=True, text=True, cwd=here).stdout
    data = json.loads(out)
    return data["tick"], [[[(t, TONES[tone]) for t, tone in row] for row in frame] for frame in data["frames"]]


COIL = ["⠈", "⠘", "⠸", "⢸", "⣸", "⣼", "⣾", "⣿", "⣷", "⣧", "⣇", "⡇", "⠇", "⠃"]
SPIN = "\x00coil"  # a cell holding the coil, which the animation spins on its own clock
