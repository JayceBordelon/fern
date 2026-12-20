"""Offline PTY checks against the unpacked release binary. No fixed ports or logins."""
import fcntl
import json
import os
from pathlib import Path
import pty
import select
import signal
import struct
import subprocess
import sys
import tempfile
import termios
import time

ROOT = Path(__file__).resolve().parents[1]
EXE = Path(sys.argv[1]).resolve()


def resize(fd, columns, rows):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, columns, 0, 0))


def read_until(fd, marker, timeout=5):
    end = time.monotonic() + timeout
    output = bytearray()
    while marker not in output:
        remaining = end - time.monotonic()
        assert remaining > 0 and select.select([fd], [], [], remaining)[0], (marker, output[-400:])
        part = os.read(fd, 65536)
        assert part, (marker, output[-400:])
        output.extend(part)
    return output


def check_screen(home, env, still):
    master, slave = pty.openpty()
    original = termios.tcgetattr(slave)
    resize(slave, 24, 21)
    with subprocess.Popen(
        [EXE, "garden", "--replay", home / "activity.jsonl"],
        stdin=slave, stdout=slave, stderr=slave, cwd=home,
        env=dict(env, FERN_REDUCED_MOTION=str(int(still))),
    ) as viewer:
        try:
            data = read_until(master, b"replayed")
            assert b"Trace startup" in data and b"! full" in data, data[-650:]
            assert b"2/4" in data and b"\x1b[?1049h" in data
            assert b"\x1b[38;2;" in data
            if still:
                assert not select.select([master], [], [], 0.35)[0], "writes while idle"
            else:
                read_until(master, b"\x1b[", 7)
            for width, height, expected in [(20, 18, b"Trace startup"), (12, 6, b"! full"), (24, 21, b"2/4")]:
                resize(slave, width, height)
                viewer.send_signal(signal.SIGWINCH)
                read_until(master, expected)
            os.write(master, b"q" if still else b"\x03")
            read_until(master, b"\x1b[?1049l")
            assert viewer.wait(timeout=3) == 0
            assert termios.tcgetattr(slave) == original
        finally:
            if viewer.poll() is None:
                viewer.kill()
            os.close(master)
            os.close(slave)


def run():
    with tempfile.TemporaryDirectory() as folder:
        home = Path(folder)
        env = dict(HOME=folder, FERN_HOME=folder, FERN_TRUECOLOR="1",
                   TERM="xterm-256color", PATH=folder)
        def cli(*args, ok=True):
            result = subprocess.run([EXE, *args], env=env, cwd=home, stdin=subprocess.DEVNULL,
                                    capture_output=True, timeout=4)
            assert (result.returncode == 0) == ok, result.stderr
            return (result.stdout + result.stderr).decode()

        version = json.loads((ROOT / "package.json").read_text())["version"]
        assert cli("--version").strip() == version
        assert "--no-orchestrator" in cli("help")
        assert "no command" in cli("removed", ok=False)
        cli("pref", "codex", "gpt-6.3-astra")
        assert "gpt-6.3-astra" in cli("pref")
        cli("pref", "--clear")
        cli("pref", "agy", "gemini-4-argon", ok=False)
        assert not (home / "fern.db").exists()
        lines = []
        for agent, title, access in [("w1", "Trace startup", None), ("w2", "Test", "full")]:
            ids = dict(run_id="fixture", agent_id=agent)
            lines.extend([
                {"agent": dict(ids, title=title, access=access, role="explorer")},
                {"event": dict(ids, kind="agent_start", ts_ms=1, recv_ms=1)},
                {"milestone": dict(ids, done=2, total=4)},
            ])
        (home / "activity.jsonl").write_text("\n".join(map(json.dumps, lines)))
        for still in [True, False]:
            check_screen(home, env, still)
        assert not (home / "fern.db").exists()
    print("Packaged CLI and terminal checks passed")


if __name__ == "__main__":
    run()
