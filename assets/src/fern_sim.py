"""Sample worker activity for the artwork scripts, independent of the CLI build."""
import json
from pathlib import Path
from brand import FROND, SEC, TEXT


def pane(columns, rows, at=None):
    """Replay the public test recording as rows of worker status text."""
    fixture = Path(__file__).resolve().parents[2] / "cli/tests/fixtures/run.jsonl"
    records = [json.loads(line) for line in fixture.read_text().splitlines()]
    agents = {r["agent"]["agent_id"]: r["agent"] for r in records if "agent" in r}
    events = [r["event"] for r in records if "event" in r]
    start = events[0]["ts_ms"]
    tick = 500

    def frame(ms):
        states = {"main": "working"}
        for event in events:
            if event["ts_ms"] > start + ms:
                break
            states[event["agent_id"]] = "done" if event["kind"] == "agent_end" else "working"
        lines = [[("Session", FROND)]]
        for who, state in states.items():
            agent = agents[who]
            label = agent["role"] or "lead"
            lines += [[], [(f"{label}  {state}"[:columns], TEXT)], [(agent["model"][:columns], SEC)]]
        return (lines + [[] for _ in range(rows)])[:rows]

    times = range(0, events[-1]["ts_ms"] - start + tick, tick) if at is None else [at * 1000]
    return tick, [frame(ms) for ms in times]


COIL = ["⠈", "⠘", "⠸", "⢸", "⣸", "⣼", "⣾", "⣿", "⣷", "⣧", "⣇", "⡇", "⠇", "⠃"]
SPIN = "\x00coil"  # a cell holding the coil, which the animation spins on its own clock
