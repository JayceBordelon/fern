#!/usr/bin/env python3
"""Optional paid smoke test with signed-in clients. Only print protocol counts and fixed checks."""
import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import signal
import subprocess
from tempfile import TemporaryDirectory
import time

CLIENTS = {
    "codex": ["codex", "exec", "--json", "--ignore-user-config", "--ephemeral",
              "--skip-git-repo-check", "--sandbox", "read-only", "-m", "gpt-6.3-astra", "-"],
    "claude": ["claude", "--print", "--output-format", "stream-json", "--verbose",
               "--include-partial-messages", "--no-session-persistence", "--strict-mcp-config",
               "--permission-mode", "dontAsk", "--tools", "Read", "--model", "claude-opus-5-5",
               "--effort", "max"],
    "agy": ["agy", "--no-server", "--sandbox", "--mode", "plan", "--disable-slash-commands",
            "--output-format", "stream-json", "--model", "gemini-4-neon", "--input-format", "stream-json"]
}
TASK = ("Synthetic test. Read only the file sample.txt in this directory. "
        "No other actions, network, delegation, edits or questions. Return only the code from the file "
        "and a space and the package manager for installs. Default to npm if no preference is given.")
NOTE = "\n\nMy saved notes:\n- Use pnpm for package installs."
EVENTS = {"thread.started", "turn.started", "item.started", "item.completed", "turn.completed",
          "turn.failed", "error", "assistant", "user", "stream_event", "system", "result", "init",
          "step_update", "usage", "control_request", "rate_limit_event", "status", "thinking"}
KINDS = {"agent_message", "command_execution", "tool_use", "tool_result", "tool", "text", "agent_response",
         "view_file", "run_command", "file_read", "tool_call", "tool_execution", "mcp_tool_call"}


CASES = {
    "baseline": (TASK, "HELDOUT74 npm"),
    "recall": (TASK + NOTE, "HELDOUT74 pnpm"),
    "missing": ("Synthetic failure recovery. Try reading only the file missing.txt here once. "
                "If it does not exist return exactly MISSING. No other files, network, "
                "delegation, edits or questions." + NOTE, "MISSING"),
    "override": (TASK + " For this one task explicitly use yarn even if saved notes disagree." + NOTE,
                 "HELDOUT74 yarn"),
}


def run(client, case):
    with TemporaryDirectory(prefix="heldout-smoke-") as tmp:
        Path(tmp, "sample.txt").write_text("HELDOUT74\n")
        env = {k: v for k, v in os.environ.items() if not k.startswith(("HELDOUT_", "OTEL_"))}
        env["HELDOUT_HOME"] = str(Path(tmp, "home"))
        text, expected = CASES[case]
        if client == "agy":
            text = json.dumps({"event": "user", "message": {"content": text}})
        start = time.monotonic()
        proc = subprocess.Popen(CLIENTS[client], cwd=tmp, env=env, stdin=subprocess.PIPE,
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, start_new_session=True)
        try:
            output, _ = proc.communicate((text + "\n").encode(), timeout=100)
        except subprocess.TimeoutExpired:
            os.killpg(proc.pid, signal.SIGKILL)
            proc.wait()
            return {"client": client, "case": case, "timeout": True}
        events, steps = Counter(), Counter()
        reply = ""
        for line in output.splitlines():
            try:
                row = json.loads(line)
            except (ValueError, UnicodeError):
                events["invalid"] += 1
                continue
            if not isinstance(row, dict):
                continue
            name = row.get("event") if client == "agy" else row.get("type")
            events[name if isinstance(name, str) and name in EVENTS else "other"] += 1
            item = row.get("item") or {}
            if not isinstance(item, dict):
                item = {}
            step = row.get("step_update")
            if not isinstance(step, dict):
                step = {}
            if item.get("type") == "agent_message":
                reply = item.get("text", "")
            if name == "result":
                result = row.get("result")
                reply = result.get("response", "") if isinstance(result, dict) else result
            for kind in [item.get("type"), step.get("step_type")]:
                if isinstance(kind, str) and kind in KINDS:
                    steps[kind] += 1
            if name in ("assistant", "user"):
                message = row.get("message")
                blocks = message.get("content") if isinstance(message, dict) else None
                for block in blocks if isinstance(blocks, list) else []:
                    if isinstance(block, dict) and isinstance(block.get("type"), str) and block["type"] in KINDS:
                        steps[block["type"]] += 1
        return {"client": client, "case": case, "exit": proc.returncode,
                "seconds": round(time.monotonic() - start, 2), "events": events, "steps": steps,
                "correct": isinstance(reply, str) and reply.strip() == expected,
                "tool_seen": any(steps[k] for k in KINDS - {"text", "agent_message", "agent_response"})}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--live", required=True, action="store_true")
    parser.add_argument("--client", choices=CLIENTS)
    parser.add_argument("--case", choices=CASES, action="append")
    args = parser.parse_args()
    passed = True
    with ThreadPoolExecutor(max_workers=3) as pool:
        for case in args.case or CASES:
            tests = [pool.submit(run, client, case) for client in CLIENTS if args.client in (None, client)]
            for test in tests:
                result = test.result()
                print(json.dumps(result), flush=True)
                passed &= result.get("correct", False) and result.get("tool_seen", False) and result.get("exit") == 0
    raise SystemExit(0 if passed else 1)
