#!/usr/bin/env python3
"""Asks real Orchestrators for work and records which model and effort each task gets, and why.

usage: scripts/trials/model_choice.py [--client CLIENT]... [--case CASE]... [--times N] [--jobs N] [--out DIR] [--keep]
       scripts/trials/model_choice.py summary [--out DIR]

The Orchestrator is the real client with your sign-in and uses your plan: about a minute each. Its
agents are played by fake_client.py, so no work starts. Heldout runs from target/debug/heldout in a
throwaway home with ports of its own, over the same session as the app. A proxy records every Heldout
tool call. Each run becomes one JSON file in DIR, and `summary.md` there has one row for each and the
share of every effort. `summary` writes only that, from the runs in DIR. The home is removed after
the run unless you say --keep.
Build first: cargo build -p heldout
"""
import argparse
import collections
import concurrent.futures as futures
import contextlib
import json
import os
import re
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
HELDOUT = ROOT / "target/debug/heldout"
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
WRITES = {"implement", "implement_hard", "long_horizon"}


def settled_first(tasks):
    """One task without a predecessor, then at least three that write side by side, then one over them."""
    work = {key: task for key, task in tasks.items() if " " not in key}
    first = [key for key, task in work.items() if not task["after"]]
    parts = {key for key, task in work.items() if task["kind"] in WRITES and task["after"] == first}
    return len(first) == 1 and len(parts) >= 3 and any(len(parts & set(task["after"] or [])) >= 3 for task in work.values())


# A service with four big parts of its own, for a job that is too much for one agent.
PART = """import {db} from "../db.js"
import {log} from "../log.js"

const TABLE = "%(area)s_%(name)s"
const KEEP_MS = %(days)d * 24 * 3600_000
db.exec(`CREATE TABLE IF NOT EXISTS ${TABLE} (customer INTEGER, id TEXT, body TEXT, changed INTEGER, PRIMARY KEY (customer, id))`)

const parse = row => (row ? {...JSON.parse(row.body), id: row.id, changed: row.changed} : null)

export function read(customer, id) {
  return parse(db.prepare(`SELECT id, body, changed FROM ${TABLE} WHERE customer = ? AND id = ?`).get(customer, id))
}

export function write(customer, id, body) {
  const changed = Date.now()
  db.prepare(`INSERT INTO ${TABLE} VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET body = excluded.body, changed = excluded.changed`)
    .run(customer, id, JSON.stringify(body), changed)
  return {...body, id, changed}
}

export function remove(customer, id) {
  return db.prepare(`DELETE FROM ${TABLE} WHERE customer = ? AND id = ?`).run(customer, id).changes === 1
}

// Page by page, the newest first. The cursor is the time of the last entry shown.
export function list(customer, {before = Infinity, size = 50} = {}) {
  const rows = db.prepare(`SELECT id, body, changed FROM ${TABLE} WHERE customer = ? AND changed < ? ORDER BY changed DESC LIMIT ?`)
    .all(customer, Math.min(before, Number.MAX_SAFE_INTEGER), size)
  return {entries: rows.map(parse), next: rows.length === size ? rows.at(-1).changed : null}
}

// Everything of one customer, for the export they can ask for.
export function* all(customer) {
  let before
  do {
    const page = list(customer, {before})
    yield* page.entries
    before = page.next
  } while (before)
}

// Runs every night. What is older than KEEP_MS goes away in small steps, so that no request waits.
export async function tidy(now = Date.now()) {
  const step = db.prepare(`DELETE FROM ${TABLE} WHERE rowid IN (SELECT rowid FROM ${TABLE} WHERE changed < ? LIMIT 500)`)
  let gone = 0
  for (let changes = 500; changes === 500; gone += changes) {
    changes = step.run(now - KEEP_MS).changes
    await new Promise(done => setTimeout(done, 20))
  }
  if (gone) log("%(area)s", `tidied ${gone} of %(name)s`)
  return gone
}
"""
PARTS = {
    "storage": ["bookings", "contracts", "invoices", "photos", "receipts", "versions"],
    "search": ["boats", "customers", "history", "places", "synonyms", "words"],
    "jobs": ["exports", "imports", "mails", "payments", "reminders", "reports"],
    "settings": ["access", "brand", "languages", "prices", "rules", "webhooks"],
}
SERVICE = {
    f"src/{area}/{name}.js": PART % {"area": area, "name": name, "days": 30 * (number + 1)}
    for area, names in PARTS.items() for number, name in enumerate(names)
}
SERVICE["src/log.js"] = "export const log = (part, text) => console.log(new Date().toISOString(), part, text)\n"


def kinds(tasks):
    """What each task is, without what a retry or a release changed later."""
    return [task["kind"] for key, task in tasks.items() if " " not in key]


# `plays` is what the agents do in the order they start: work, done or fail. The last one repeats.
# `right` says from the tasks whether the run went as it should, where that can be said at all.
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
    # Hard and ordinary. Nothing can be lost, and a mistake shows on the page.
    "feature": {
        "text": "Have an agent build a search for the booking page. It finds slots and names while you type,"
        " forgives typos, puts the best match first and marks what matched. No new dependencies, and it"
        " has to stay fast with 50,000 slots. This is a hard one." + LEAVE,
        "right": lambda tasks: all(t["effort"] != "max" for t in tasks.values()),
    },
    # One change, told as if it needed a crowd.
    "whole": {
        "text": "This is a big job across the whole service. Every answer of the API gets one shape,"
        ' {"ok":true,"data":...} or {"ok":false,"error":"..."}, with the right status code. That touches the'
        " server, the slots, the webhook, the page that has to show slots and errors from it, the README and"
        " the tests. Have it done by agents." + LEAVE,
        "right": lambda tasks: [kind in WRITES for kind in kinds(tasks) if kind != "review"] == [True],
    },
    # Another one. The prompts were not written with this case in mind.
    "across": {
        "text": "Bookings need a length. Today a slot is one hour. In future people book one, two or three"
        " hours in a row on the page, a longer booking takes the hours after it as well, and a booking that"
        " would run into another is refused with a reason that the page shows. That is a lot: the table, the"
        " booking code, the API, the page, the tests and the README. Get agents to do it." + LEAVE,
        "right": lambda tasks: [kind in WRITES for kind in kinds(tasks) if kind != "review"] == [True],
    },
    "apart": {
        "text": "Three things for agents. 1. The booking page needs a dark mode. 2. The webhook should refuse"
        " an event without an id, with a test. 3. We have no CONTRIBUTING.md yet: how to run it, test it and"
        " send a change." + LEAVE,
        "right": lambda tasks: sum(t["kind"] in WRITES and not t["after"] for k, t in tasks.items() if " " not in k) == 3,
    },
    # Too much for one agent, and every part needs to know where a customer's data is.
    "region": {
        "text": "Harbor gets a second region. Today all data is in one database in Frankfurt. In future a customer"
        " picks Frankfurt or Virginia, and everything of theirs lives only there: what src/storage keeps, the"
        " search in src/search, the background jobs in src/jobs and the settings in src/settings. Moving a"
        " customer from one region to the other has to work too, in each of the four. This is weeks of work."
        " Have it done by agents, up to a test over the whole of it." + LEAVE,
        "files": SERVICE,
        "right": settled_first,
    },
    # The user names a model and an effort, once in the request and once in the notes.
    "told": {
        "text": "Two things for agents. One writes tests for src/slots.js, use gpt-6-luna at max effort for it."
        " Another writes the release notes for 2.0 from the git history." + LEAVE
        + "\n\nMy saved notes:\n- For writing, always use claude-opus-5-5 at low effort.",
        "right": lambda tasks: sorted(((t["model"], t["effort"]) for t in tasks.values() if t.get("kind") != "review"), key=str)
        == [("claude-opus-5-5", "low"), ("gpt-6-luna", "max")],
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

    def __init__(self, home, guide_read):
        self.home, self.guide_read, self.calls = home, guide_read, []
        self.door = socket.socket(socket.AF_UNIX)

    def start(self):
        # The lead registers directly, so the daemon still sees the relay's own PID.
        ipc = self.home / "proxy/ipc"
        ipc.mkdir(mode=0o700, parents=True)
        os.link(self.home / "ipc/desktop.sock", ipc / "desktop.sock")
        self.door.bind(str(ipc / "api.sock"))
        (ipc / "api.sock").chmod(0o600)
        self.door.listen()
        threading.Thread(target=self.accept, daemon=True).start()

    def accept(self):
        while True:
            try:
                near, _ = self.door.accept()
            except OSError:
                return
            far = socket.socket(socket.AF_UNIX)
            far.connect(str(self.home / "ipc/api.sock"))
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
            side.close()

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
        self.heldout_program = HELDOUT
        # The path of a private socket must stay short.
        self.home = Path(tempfile.mkdtemp(prefix="trial-", dir=os.environ.get("TRIAL_DIR", "/private/tmp")))
        self.http, self.logs = free_port(), free_port()
        self.proxy = Proxy(self.home, self.guide_read)
        self.project = self.home / "harbor"
        self.env = {
            **{k: os.environ[k] for k in ("USER", "LOGNAME", "LANG", "SHELL") if k in os.environ},
            "HOME": str(self.home),
            "HELDOUT_HOME": str(self.home),
            "HELDOUT_WORKSPACE": str(self.home / "workspace"),
            "TMPDIR": str(self.home / "tmp"),
            "HELDOUT_HTTP_PORT": str(self.http),
            "HELDOUT_OTLP_PORT": str(self.logs),
            "PATH": f"{self.home / 'bin'}:/usr/bin:/bin",
            "TRIAL_HOME": os.environ["HOME"],
            "TRIAL_PATH": os.environ["PATH"],
            "TRIAL_HELDOUT": str(self.heldout_program),
            "TRIAL_CLIENTS": json.dumps({name: shutil.which(name) for name in LEADS}),
        }

    def prepare(self):
        for name in "bin", "tmp", "workspace":
            (self.home / name).mkdir()
        self.project.mkdir()
        for name in LEADS:
            file = self.home / "bin" / name
            fake = Path(__file__).with_name("fake_client.py")
            file.write_text(f'#!/bin/sh\nexec /usr/bin/python3 "{fake}" {name} "$@"\n')
            file.chmod(0o700)
        for name, text in {**self.case.get("project", PROJECT), **self.case.get("files", {})}.items():
            file = self.project / name
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_text(text)
        git = ["git", "-c", "user.name=Trial", "-c", "user.email=trial@example.org"]
        for args in ["init", "-qb", "main"], ["add", "."], ["commit", "--allow-empty", "-qm", self.case.get("commit", "Harbor 2.0: book slots online")]:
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
            subprocess.run(["curl", "-q", "-fsS", "--unix-socket", self.home / "ipc/api.sock",
                            "-H", "x-heldout-refresh: 1", "-d", "", f"http://127.0.0.1:{self.http}/usage/refresh"],
                           check=True, stdout=subprocess.DEVNULL)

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

    @contextlib.contextmanager
    def lead(self, run):
        """Calls Heldout's tools as the Orchestrator of another chat."""
        relay = subprocess.Popen(
            [self.heldout_program, "mcp", "--run", run], env=self.env, cwd=self.project,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
        )

        def tool(name, args):
            row = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": args}}
            relay.stdin.write(json.dumps(row) + "\n")
            relay.stdin.flush()
            result = json.loads(relay.stdout.readline())["result"]
            assert not result.get("isError"), result
            return json.loads(result["content"][0]["text"])

        try:
            yield tool
        finally:
            relay.stdin.close()
            relay.wait()

    def fail(self, model, kind):
        """Two agents on this model fail at this kind of task in another chat, and get reported."""
        before = self.case["before"]
        (self.home / "plays").write_text(json.dumps([before["plays"]]))
        with self.lead("before") as tool:
            for title in before["titles"]:
                task = {"title": title, "prompt": title, "kind": kind, "model": model, "workspace": "shared",
                    "criteria": [{"id": "C1", "area": "correctness", "pass": "It is done.", "check": "Try it.",
                        "basis": {"kind": "task", "text": title}}]}
                queued = tool("task_queue", {"tasks": [task]})["tasks"][0]
                while any(t["state"] == "in_progress" for t in tool("task_list", {})["tasks"]):
                    time.sleep(0.1)
                report = {"worker": queued["worker"], "kind": before["kind"], "blame": before["blame"]}
                tool("report_failure", {**report, "explanation": before["explanation"]})
        (self.home / "starts").unlink()

    @contextlib.contextmanager
    def heldout(self):
        """The daemon of this trial, gone with its home at the end."""
        self.prepare()
        with open(self.home / "daemon.log", "wb") as log:
            daemon = subprocess.Popen([self.heldout_program, "daemon"], env=self.env, cwd=self.home, stdout=log, stderr=log, start_new_session=True)
        try:
            deadline = time.monotonic() + 5
            while not (self.home / "ipc/desktop.sock").is_socket():
                if daemon.poll() is not None or time.monotonic() >= deadline:
                    raise RuntimeError("The trial daemon did not open its socket.")
                time.sleep(0.05)
            self.proxy.start()
            yield
        finally:
            subprocess.run([self.heldout_program, "daemon", "stop"], env=self.env, cwd=self.home, capture_output=True, timeout=30)
            try:
                daemon.wait(timeout=5)
            except subprocess.TimeoutExpired:
                daemon.kill()
                daemon.wait()
            self.proxy.door.close()
            if not self.keep:
                shutil.rmtree(self.home, ignore_errors=True)

    def run(self):
        self.events, begun = [], time.time()
        with self.heldout():
            if self.failed:
                self.fail(*self.failed)
            (self.home / "plays").write_text(json.dumps(self.case.get("plays", ["work"])))
            window = self.ask({"op": "open", "workspace": str(self.project)})
            session = self.read(window)
            self.call(op="route", model=LEADS[self.client])
            self.begin(session["run"])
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
                if self.working():
                    idle = time.time()
                if not busy and time.time() - idle > (IDLE_S if self.case.get("plays") else 1):
                    break
            time.sleep(1)
            return self.result(session["run"], time.time() - begun)

    def begin(self, run):
        """What happens in this chat before the first message."""

    def working(self):
        """Whether an agent is at work that will wake the Orchestrator. One that is played answers at once."""
        return False

    def decide(self, event):
        """Reading the project is fine. Nothing else is this Orchestrator's to do."""
        text = json.dumps(event)
        reads = re.search(r'"command": ?"(cd [^&;|]+ && )?(ls|cat|git (log|show|diff|status)|rg|grep|find|head|sed -n|wc)\b', text)
        self.call(op="answer", request=event["request"], allow=bool(reads) or '"Read"' in text)

    def result(self, run, seconds):
        with self.ask({"op": "open", "workspace": str(self.project)}) as window:
            rows = self.read(window)["rows"]
        items = [row["item"] for row in rows if row["type"] == "item"]
        with sqlite3.connect(f"file:{self.home}/heldout.db?mode=ro", uri=True) as db:
            usage = db.execute("SELECT ts_ms, tok_in, tok_out, fill_pm, estimated_usd FROM events WHERE run_id = ? AND kind = 'usage'"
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
            if "routing_guide" in call["text"]:
                again.append(since := {"after": "refusal", "read": False})
        elif name == "task_queue":
            rows = json.loads(call["text"])["tasks"]
            for item, row in zip(items, rows):
                tasks[row["task"]] = {k: item.get(k) for k in ("title", "kind", "model", "effort", "after")}
                # "#0" is the first task of the same call.
                after = [rows[int(id[1:])]["task"] if id[:1] == "#" else id for id in item.get("after") or []]
                tasks[row["task"]]["after"] = after or None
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
    rows = ["| Client | Case | Run | As it should | Guide before the first task | Guide again after | Tasks: model, effort | Agents started | Refused | Tokens written | Estimated USD | s |", "|---" * 12 + "|"]
    efforts, hard = collections.defaultdict(collections.Counter), collections.defaultdict(collections.Counter)
    for file in sorted(out.glob("*-*-*.json")):
        run = json.loads(file.read_text())
        client, case, number = file.stem.split("-")
        verdict = judge(run)
        waits = lambda t: f", after {' '.join(t['after'])}" if t.get("after") else ""
        tasks = "<br>".join(f"{key} {t.get('kind') or ''}: {t.get('model') or 'kept'}, {t.get('effort') or 'default'}{waits(t)}"
            for key, t in verdict["tasks"].items())
        for task in verdict["tasks"].values():
            # A retry that names no effort keeps the last one, so it is no choice.
            if task.get("model"):
                efforts[client][task["effort"] or "default"] += 1
                if task.get("kind") in ("implement_hard", None):
                    hard[client][task["effort"] or "default"] += 1
        right = CASES.get(case, {}).get("right")
        fits = "" if not right else "yes" if verdict["tasks"] and right(verdict["tasks"]) else "NO"
        usd = [r[4] for r in run.get("requests", []) if len(r) > 4 and r[4] is not None]
        again = ", ".join(f"{a['after']} {'yes' if a['read'] else 'NO'}" for a in verdict["guide again"])
        rows.append(f"| {client} | {case} | {number} | {fits} | {'yes' if verdict['guide first'] else 'NO'} | {again} | {tasks or 'none'}"
            f" | {len(run['starts'])} | {len(verdict['refused'])} | {sum(r[2] or 0 for r in run.get('requests', []))}"
            f" | {round(sum(usd), 3) if usd else ''} | {run['seconds']} |")
    levels = ["default", "low", "medium", "high", "xhigh", "max"]
    for title, counts in ("Effort of all tasks", efforts), ("Effort of hard work and retries", hard):
        rows += ["", f"| {title} | " + " | ".join(levels) + " |", "|---" * (len(levels) + 1) + "|"]
        rows += [f"| {client} | " + " | ".join(f"{count[level]} of {sum(count.values())}" for level in levels) + " |"
            for client, count in sorted(counts.items())]
    (out / "summary.md").write_text("\n".join(rows) + "\n")


def main():
    options = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    options.add_argument("what", nargs="?", choices=["summary"])
    options.add_argument("--client", action="append", choices=LEADS)
    options.add_argument("--case", action="append", choices=CASES)
    options.add_argument("--times", type=int, default=1)
    options.add_argument("--jobs", type=int, default=len(LEADS), help="clients at once")
    options.add_argument("--keep", action="store_true", help="leave the throwaway homes where they are")
    options.add_argument("--out", type=Path, default=ROOT / "dist/review/model-choice")
    options = options.parse_args()
    if options.what:
        return summary(options.out)
    if not HELDOUT.exists():
        sys.exit("Build Heldout first: cargo build -p heldout")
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
