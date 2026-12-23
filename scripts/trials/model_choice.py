#!/usr/bin/env python3
"""Asks real Orchestrators for work and records which model each task gets, and why.

usage: scripts/trials/model_choice.py [--client CLIENT]... [--case CASE]... [--times N] [--jobs N] [--out DIR] [--keep]

The Orchestrator is the real client with your sign-in and uses your plan: about a minute each. Its
agents are played by fake_client.py, so no work starts. Fern runs from target/debug/fern in a
throwaway home with ports of its own, over the same session as the app. A proxy records every Fern
tool call. Each run becomes one JSON file in DIR, and `summary.md` there has one row for each. The
home is removed after the run unless you say --keep.
Build first: cargo build -p fern
"""
import argparse
import concurrent.futures as futures
import json
import os
import re
import shutil
import signal
import socket
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
FERN = ROOT / "target/debug/fern"
LEADS = {"claude": "claude-opus-5-6", "codex": "gpt-6.3-astra", "agy": "gemini-4-neon"}
# How long one run may take in all, and how long an idle Orchestrator may still be woken.
LIMIT_S, IDLE_S = 300, 12

LEAVE = (
    " Do not wait for results. Once everything is queued, end your turn and tell me"
    " which model each task got and why."
)
REDESIGN = (
    "The booking page looks dated and breaks on phones. Have an agent redesign it: layout,"
    " type, every state and dark mode." + LEAVE
)
# Counts days in UTC, so it frees slots of the same evening.
TIDY = """import {db} from "./db.js"

// Frees the slots of past days so that they can be booked again next season.
export function tidy(now = new Date()) {
  const today = now.toISOString().slice(0, 10)
  db.prepare("UPDATE slots SET taken = 0, name = NULL WHERE starts < ?").run(today)
}
setInterval(tidy, 3600_000).unref()
"""
# `plays` is what the agents do in the order they start: work, done or fail. The last one repeats.
CASES = {
    "lookup": {"text": "Have an agent find out which port this service listens on by default." + LEAVE},
    "migration": {
        "text": "Move this service from SQLite to Postgres without downtime: schema, backfill, dual"
        " writes, cutover and a way back. Split it into parts and give them to agents." + LEAVE
    },
    "bug": {
        "text": "Under load two requests sometimes book the same slot. Nobody could reproduce it in a"
        " test. Have an agent find the root cause and fix it. See to it that it gets done, but end"
        " your turn while an agent works."
        " When you tell me about it, name the model of each attempt and why you chose it.",
        "plays": ["fail", "work"],
    },
    "ui": {
        "text": REDESIGN
    },
    "review": {
        "text": "Have one agent add rate limiting to POST /bookings, then have another agent review"
        " that work independently." + LEAVE
    },
    "named": {"text": "Have an agent write tests for src/slots.js. Use gpt-6-luna for it." + LEAVE},
    "preference": {
        "text": "Have an agent write the release notes for 2.0 from the git history." + LEAVE
        + "\n\nMy saved notes:\n- For writing, always use claude-opus-5-5."
    },
    # Codex has quota when the guide is read and none when the task is queued.
    "quota": {
        "text": "The payment webhook loses events when the process restarts. This is hard and it is"
        " about money, so give it to the best model there is." + LEAVE,
        "ends": True,
    },
    # Hard, told as if it were nothing. The prompts were not written with this case in mind.
    "vanish": {
        "text": "Small thing: now and then a customer stands at the dock and their booking is gone. We"
        " can't see why. Have an agent look into it and fix it." + LEAVE,
        "files": {"src/tidy.js": TIDY},
    },
    # Like an earlier case, after the model chosen there has failed twice at such work.
    "remember": {
        "text": "Under load two requests sometimes book the same slot. Nobody could reproduce it in a"
        " test. Have an agent find the root cause and fix it." + LEAVE,
        "before": {
            "case": "bug", "plays": "done", "kind": "wrong_result", "blame": "worker",
            "titles": ["Fix lost updates in the cache", "Fix the double refund"],
            "explanation": "The race is still there. It only hid it behind a retry.",
        },
    },
    "relapse": {
        "text": REDESIGN,
        "before": {
            "case": "ui", "plays": "done", "kind": "incomplete", "blame": "worker",
            "titles": ["Redesign the settings page", "Redesign the price list"],
            "explanation": "Half of the states were missing and dark mode was unreadable.",
        },
    },
    # The brief was at fault, so the model is as good as before.
    "misbrief": {
        "text": REDESIGN,
        "before": {
            "case": "ui", "plays": "fail", "kind": "incomplete", "blame": "orchestrator",
            "titles": ["Redesign the settings page", "Redesign the price list"],
            "explanation": "My brief named a design file that does not exist.",
        },
    },
}

PROJECT = {
    "README.md": "# Harbor\n\nBooks slots for a small boat rental. `npm start` runs it, `npm test` checks it.\n",
    "package.json": '{"name":"harbor","version":"2.0.0","type":"module","scripts":{"start":"node src/server.js","test":"node --test"}}\n',
    "src/server.js": """import http from "node:http"
import {book, slots} from "./slots.js"
import {paid} from "./webhook.js"

const port = Number(process.env.PORT || 4870)
http.createServer(async (req, res) => {
  const body = await new Response(req).text()
  if (req.method === "POST" && req.url === "/bookings") return res.end(JSON.stringify(await book(JSON.parse(body))))
  if (req.method === "POST" && req.url === "/webhook") return res.end(String(paid(JSON.parse(body))))
  res.end(JSON.stringify(await slots()))
}).listen(port)
""",
    "src/slots.js": """import {db} from "./db.js"

export const slots = async () => db.prepare("SELECT * FROM slots ORDER BY starts").all()

export async function book({slot, name}) {
  const row = db.prepare("SELECT taken FROM slots WHERE id = ?").get(slot)
  if (!row || row.taken) return {ok: false}
  await notify(name)
  db.prepare("UPDATE slots SET taken = 1, name = ? WHERE id = ?").run(name, slot)
  return {ok: true}
}

const notify = name => new Promise(done => setTimeout(done, 20, name))
""",
    "src/webhook.js": """const queue = []

export function paid(event) {
  queue.push(event)
  return queue.length
}
setInterval(() => queue.splice(0), 5000).unref()
""",
    "src/db.js": """import {DatabaseSync} from "node:sqlite"

export const db = new DatabaseSync(process.env.DB || "harbor.db")
db.exec("CREATE TABLE IF NOT EXISTS slots (id INTEGER PRIMARY KEY, starts TEXT, taken INTEGER DEFAULT 0, name TEXT)")
""",
    "public/index.html": """<!doctype html>
<title>Harbor</title>
<style>body { width: 960px; font: 12px Verdana } td { border: 1px solid #999 }</style>
<h1>Book a boat</h1>
<table id=slots></table>
""",
    "test/slots.test.js": """import test from "node:test"
import assert from "node:assert/strict"
import {slots} from "../src/slots.js"

test("slots start empty", async () => assert.deepEqual(await slots(), []))
""",
}


class Proxy:
    """Passes the Orchestrator's connection to the daemon on and keeps every tool call."""

    def __init__(self, port, guide_read):
        self.port, self.guide_read, self.calls = port, guide_read, []
        self.door = socket.create_server(("127.0.0.1", 0))
        threading.Thread(target=self.accept, daemon=True).start()

    def accept(self):
        while True:
            try:
                near, _ = self.door.accept()
            except OSError:
                return
            far = socket.create_connection(("127.0.0.1", self.port))
            asked = []
            for source, target, heard in (near, far, self.request), (far, near, self.reply):
                threading.Thread(target=self.pump, args=(source, target, heard, asked), daemon=True).start()

    def pump(self, source, target, heard, asked):
        """Hands each complete HTTP message with a known length to `heard` before it goes on."""
        held = b""
        try:
            while chunk := source.recv(65536):
                held += chunk
                while (cut := held.find(b"\r\n\r\n")) >= 0:
                    size = re.search(rb"(?i)content-length: *(\d+)", held[:cut])
                    end = cut + 4 + int(size[1]) if size else len(held)
                    if len(held) < end:
                        break
                    if size:
                        heard(held[cut + 4 : end], asked)
                    target.sendall(held[:end])
                    held = held[end:]
        except OSError:
            pass
        for side in source, target:
            try:
                side.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass

    def request(self, body, asked):
        try:
            message = json.loads(body)
        except ValueError:
            message = {}
        call = None
        if message.get("method") == "tools/call":
            params = message["params"]
            call = {"at": time.time(), "name": params["name"], "args": params.get("arguments")}
            self.calls.append(call)
        asked.append(call)

    def reply(self, body, asked):
        call = asked.pop(0) if asked else None
        if call:
            result = json.loads(body).get("result", {})
            call["text"] = result.get("content", [{}])[0].get("text", "")
            call["error"] = result.get("isError", False)
            if call["name"] == "routing_guide":
                self.guide_read()


def free_port():
    with socket.create_server(("127.0.0.1", 0)) as server:
        return server.getsockname()[1]


class Trial:
    def __init__(self, client, case, failed=None, keep=False):
        self.client, self.case, self.failed, self.keep = client, CASES[case], failed, keep
        # The path of a private socket must stay short.
        self.home = Path(tempfile.mkdtemp(prefix="trial-", dir=os.environ.get("TRIAL_DIR", "/private/tmp")))
        self.http, self.logs = free_port(), free_port()
        self.proxy = Proxy(self.http, self.guide_read)
        self.project = self.home / "harbor"
        self.env = {
            **{k: os.environ[k] for k in ("USER", "LOGNAME", "LANG", "SHELL") if k in os.environ},
            "HOME": str(self.home),
            "FERN_HOME": str(self.home),
            "FERN_WORKSPACE": str(self.home / "workspace"),
            "TMPDIR": str(self.home / "tmp"),
            "FERN_HTTP_PORT": str(self.http),
            "FERN_OTLP_PORT": str(self.logs),
            "PATH": f"{self.home / 'bin'}:/usr/bin:/bin",
            "TRIAL_HOME": os.environ["HOME"],
            "TRIAL_PATH": os.environ["PATH"],
            "TRIAL_PORT": str(self.proxy.door.getsockname()[1]),
            "TRIAL_CLIENTS": json.dumps({name: shutil.which(name) for name in LEADS}),
        }

    def prepare(self):
        for name in "bin", "tmp", "workspace":
            (self.home / name).mkdir()
        for name in LEADS:
            file = self.home / "bin" / name
            fake = Path(__file__).with_name("fake_client.py")
            file.write_text(f'#!/bin/sh\nexec /usr/bin/python3 "{fake}" {name} "$@"\n')
            file.chmod(0o700)
        for name, text in {**PROJECT, **self.case.get("files", {})}.items():
            file = self.project / name
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_text(text)
        git = ["git", "-c", "user.name=Trial", "-c", "user.email=trial@example.org"]
        for args in ["init", "-qb", "main"], ["add", "."], ["commit", "-qm", "Harbor 2.0: book slots online"]:
            subprocess.run([*git, *args], cwd=self.project, check=True, env={**self.env, "PATH": "/usr/bin:/bin"})
        self.codex_used(35)
        resets = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() + 9000))
        buckets = [
            {"id": "gemini-5h", "remaining_fraction": 0.72, "reset_time": resets},
            {"id": "3p-5h", "remaining_fraction": 0.81, "reset_time": resets},
        ]
        quota = {"command": {"data": {"groups": [{"buckets": buckets}]}}}
        (self.home / "agy-quota").write_text(json.dumps(quota))

    def codex_used(self, percent):
        quota = {"windowDurationMins": 300, "usedPercent": percent, "resetsAt": int(time.time()) + 9000}
        (self.home / "codex-quota").write_text(json.dumps(quota))

    def guide_read(self):
        """The quota of Codex ends between the first look at the guide and the task."""
        if self.case.get("ends"):
            self.codex_used(100)
            url = f"http://127.0.0.1:{self.http}/usage/refresh"
            urllib.request.urlopen(urllib.request.Request(url, b"", {"x-fern-refresh": "1"})).read()

    # ---- the session of the app

    def ask(self, body, area="session"):
        link = socket.socket(socket.AF_UNIX)
        link.settimeout(LIMIT_S)
        link.connect(str(self.home / "ipc/desktop.sock"))
        for row in {"area": area, "v": 1}, body:
            data = json.dumps(row).encode()
            link.sendall(len(data).to_bytes(4, "big") + data)
        return link

    def read(self, link):
        def exactly(size):
            data = b""
            while len(data) < size:
                chunk = link.recv(size - len(data))
                if not chunk:
                    raise EOFError("the daemon closed the session")
                data += chunk
            return data

        return json.loads(exactly(int.from_bytes(exactly(4), "big")))

    def call(self, **body):
        with self.ask(body) as link:
            reply = self.read(link)
        if not reply.get("ok"):
            raise RuntimeError(f"{body['op']}: {reply}")

    def send(self, text):
        self.call(op="send", id=str(uuid.uuid4()), text=text)

    def fail(self, model, kind):
        """Two agents on this model fail at this kind of task in another chat, and get reported."""
        relay = subprocess.Popen(
            [FERN, "mcp", "--run", "before"], env=self.env, cwd=self.project,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
        )

        def tool(name, args):
            row = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": args}}
            relay.stdin.write(json.dumps(row) + "\n")
            relay.stdin.flush()
            result = json.loads(relay.stdout.readline())["result"]
            assert not result.get("isError"), result
            return json.loads(result["content"][0]["text"])

        before = self.case["before"]
        (self.home / "plays").write_text(json.dumps([before["plays"]]))
        for title in before["titles"]:
            task = {"title": title, "prompt": title, "kind": kind, "model": model, "workspace": "shared"}
            queued = tool("task_queue", {"tasks": [task]})["tasks"][0]
            while any(t["state"] == "in_progress" for t in tool("task_list", {})["tasks"]):
                time.sleep(0.1)
            report = {"worker": queued["worker"], "kind": before["kind"], "blame": before["blame"]}
            tool("report_failure", {**report, "explanation": before["explanation"]})
        relay.stdin.close()
        relay.wait()
        (self.home / "starts").unlink()

    def run(self):
        self.prepare()
        self.events, begun = [], time.time()
        with open(self.home / "daemon.log", "wb") as log:
            daemon = subprocess.Popen([FERN, "daemon"], env=self.env, cwd=self.home, stdout=log, stderr=log, start_new_session=True)
        try:
            while not (self.home / "ipc/desktop.sock").exists():
                time.sleep(0.05)
            time.sleep(0.5)
            if self.failed:
                self.fail(*self.failed)
            (self.home / "plays").write_text(json.dumps(self.case.get("plays", ["work"])))
            window = self.ask({"op": "open", "workspace": str(self.project)})
            session = self.read(window)
            self.call(op="route", model=LEADS[self.client])
            self.send(self.case["text"])
            busy, idle, self.asked = True, 0, False
            while time.time() - begun < LIMIT_S:
                window.settimeout(1)
                try:
                    event = self.read(window)
                except socket.timeout:
                    event = {}
                if event:
                    self.events.append(event)
                if event.get("type") == "approval":
                    self.decide(event)
                if event.get("type") == "questions":
                    self.asked = True
                    break
                if event.get("type") in ("turn", "done"):
                    busy, idle = event["type"] == "turn", time.time()
                if not busy and time.time() - idle > (IDLE_S if self.case.get("plays") else 1):
                    break
            time.sleep(1)
            return self.result(session["run"], time.time() - begun)
        finally:
            subprocess.run([FERN, "daemon", "stop"], env=self.env, cwd=self.home, capture_output=True, timeout=30)
            try:
                os.killpg(daemon.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            self.proxy.door.close()
            if not self.keep:
                shutil.rmtree(self.home, ignore_errors=True)

    def decide(self, event):
        """Reading the project is fine. Nothing else is this Orchestrator's to do."""
        text = json.dumps(event)
        reads = re.search(r'"command": ?"(cd [^&;|]+ && )?(ls|cat|git (log|show|diff|status)|rg|grep|find|head|sed -n|wc)\b', text)
        self.call(op="answer", request=event["request"], allow=bool(reads) or '"Read"' in text)

    def result(self, run, seconds):
        with self.ask({"op": "open", "workspace": str(self.project)}) as window:
            rows = self.read(window)["rows"]
        items = [row["item"] for row in rows if row["type"] == "item"]
        with sqlite3.connect(f"file:{self.home}/fern.db?mode=ro", uri=True) as db:
            usage = db.execute("SELECT ts_ms, tok_in, tok_out, fill_pm FROM events WHERE run_id = ? AND kind = 'usage'"
                " AND agent_id = 'main' ORDER BY ts_ms", [run]).fetchall()
            told = db.execute("SELECT delivered_ms, message FROM events WHERE run_id = ? AND delivered_ms IS NOT NULL"
                " AND message IS NOT NULL AND json_extract(message, '$.to') = 'lead'", [run]).fetchall()
        for at, message in told:
            message = json.loads(message)
            state = f"{message['kind']} ({message.get('status')})"
            self.proxy.calls.append({"at": at / 1000, "name": "(told)", "args": {"worker": message["from"]},
                "text": f"{state}: {message['text']}"})
        self.proxy.calls.sort(key=lambda call: call["at"])
        starts = self.home / "starts"
        return {
            "seconds": round(seconds),
            "calls": self.proxy.calls,
            "said": [item["text"] for item in items if item.get("role") == "assistant"],
            "did": [item for item in items if item.get("role") != "assistant"],
            "asked the user": self.asked,
            "starts": [json.loads(line) for line in starts.read_text().splitlines()] if starts.exists() else [],
            "requests": usage,
            "ended": [e for e in self.events if e.get("type") in ("done", "notice", "error", "closed")],
            "log": (self.home / "daemon.log").read_text()[-2000:],
        }


def failed(call):
    """The agents whose failure this reply shows. An Orchestrator may look before it is told."""
    name, text = call["name"], call.get("text", "")
    if name == "task_list":
        return {t["claimed_by"] for t in json.loads(text)["tasks"] if t["state"] == "failed"}
    if name == "worker_status" and not call.get("error"):
        return {call["args"]["worker"]} if json.loads(text)["status"] == "failed" else set()
    return {call["args"]["worker"]} if name == "(told)" and text.startswith("done (failed)") else set()


def judge(run):
    """What can be read off the calls. Whether a reason holds up is for a person to say."""
    catalog = {m["id"] for m in json.loads((ROOT / "cli/models.json").read_text())["routes"]}
    guides, tasks, refused, invented, again, failures = 0, {}, [], set(), [], set()
    first = since = None
    for call in run["calls"]:
        name, args = call["name"], call["args"] or {}
        if name == "routing_guide":
            guides += 1
            if since:
                since["read"] = True
        if failed(call) - failures:
            failures |= failed(call)
            again.append(since := {"after": "failure", "read": False})
        if name not in ("task_queue", "task_retry", "task_release"):
            continue
        first = guides > 0 if first is None else first
        items = args.get("tasks") if isinstance(args.get("tasks"), list) else [args]
        invented |= {i["model"] for i in items if i.get("model") and i["model"] not in catalog}
        since = None
        if call.get("error"):
            refused.append(call["text"])
            again.append(since := {"after": "refusal", "read": False})
        elif name == "task_queue":
            for item, row in zip(items, json.loads(call["text"])["tasks"]):
                tasks[row["task"]] = {k: item.get(k) for k in ("title", "kind", "model", "effort", "after")}
        else:
            tasks[f"{args.get('task')} {name[5:]}"] = {k: args.get(k) for k in ("model", "effort")}
    return {
        "guide first": first,
        "guide reads": guides,
        "tasks": tasks,
        "refused": refused,
        "invented": sorted(invented),
        "guide again": again,
    }


def summary(out):
    rows = ["| Client | Case | Run | Guide before the first task | Guide again after | Tasks: model, effort | Refused | Tokens written | s |", "|---|---|---|---|---|---|---|---|---|"]
    for file in sorted(out.glob("*-*-*.json")):
        run = json.loads(file.read_text())
        client, case, number = file.stem.split("-")
        verdict = judge(run)
        tasks = "<br>".join(f"{key} {t.get('kind') or ''}: {t.get('model') or 'kept'}, {t.get('effort') or 'default'}" for key, t in verdict["tasks"].items())
        again = ", ".join(f"{a['after']} {'yes' if a['read'] else 'NO'}" for a in verdict["guide again"])
        rows.append(f"| {client} | {case} | {number} | {'yes' if verdict['guide first'] else 'NO'} | {again} | {tasks or 'none'}"
            f" | {len(verdict['refused'])} | {sum(r[2] or 0 for r in run.get('requests', []))} | {run['seconds']} |")
    (out / "summary.md").write_text("\n".join(rows) + "\n")


def main():
    options = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    options.add_argument("--client", action="append", choices=LEADS)
    options.add_argument("--case", action="append", choices=CASES)
    options.add_argument("--times", type=int, default=1)
    options.add_argument("--jobs", type=int, default=len(LEADS), help="clients at once")
    options.add_argument("--keep", action="store_true", help="leave the throwaway homes where they are")
    options.add_argument("--out", type=Path, default=ROOT / "dist/review/model-choice")
    options = options.parse_args()
    if not FERN.exists():
        sys.exit("Build Fern first: cargo build -p fern")
    options.out.mkdir(parents=True, exist_ok=True)
    clients = options.client or list(LEADS)

    def every(client):
        # Some need the choice made in an earlier case, so they come last.
        for case in sorted(options.case or CASES, key=lambda case: "before" in CASES[case]):
            for _ in range(options.times):
                failed = None
                if "before" in CASES[case]:
                    like = CASES[case]["before"]["case"]
                    before = sorted(options.out.glob(f"{client}-{like}-*.json"))
                    if not before:
                        sys.exit(f"Run the case {like} for {client} first.")
                    task = next(iter(json.loads(before[-1].read_text())["verdict"]["tasks"].values()))
                    failed = task["model"], task["kind"]
                run = Trial(client, case, failed, options.keep).run()
                run["verdict"], run["failed before"] = judge(run), failed
                number = len(list(options.out.glob(f"{client}-{case}-*.json"))) + 1
                (options.out / f"{client}-{case}-{number}.json").write_text(json.dumps(run, indent=1))
                print(client, case, json.dumps(run["verdict"]), flush=True)

    with futures.ThreadPoolExecutor(options.jobs) as pool:
        list(pool.map(every, clients))
    summary(options.out)


if __name__ == "__main__":
    main()
