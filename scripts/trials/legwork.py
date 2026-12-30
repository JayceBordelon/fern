#!/usr/bin/env python3
"""Gives one real agent a task with much to read and a long test run, and records what it hands on.

usage: scripts/trials/legwork.py [--client CLIENT]... [--jobs N] [--out DIR] [--keep]
       scripts/trials/legwork.py check PROJECT

The agent is the real client with your sign-in, on the model that leads in the other trials, and so
are its child tasks. It works with full access in a throwaway copy, like any agent of Heldout. No
Orchestrator is asked: this script queues the task itself. Five of 40 routes let somebody change
data without permission, each in another way that no search for one word finds, and one route fails
its test. `npm run check` takes about four minutes and prints 1,000 lines. Each run becomes one JSON
file in DIR, and `summary.md` says which work went to which model, what it cost and whether the
result is right. `check` says that of a project alone. The rest is as in model_choice.py.
"""
import argparse
import concurrent.futures as futures
import json
import re
import sqlite3
import subprocess
import sys
import time
from pathlib import Path

import model_choice

LIMIT_S = 2400
NAMES = """anchors berths boats bookings buoys captains charts crews deposits docks engines extras fenders
fuel gear guests harbors hours invoices jackets keys lessons lockers logs maps moorings notes oars paddles
permits prices ramps refunds repairs routes sails seasons tides tours winches""".split()
WHO = """// Who may do what. A request without a role comes from somebody who is not signed in.
export function staff(req) {
  if (req.role !== "staff") throw Object.assign(new Error("not allowed"), {status: 403})
}

export const only = (role, then) => (req, store) => (req.role === role ? then(req, store) : {status: 403})

const visits = []

// Keeps the last visits for the daily report.
export function visit(req, page) {
  visits.push({page, role: req.role, at: Date.now()})
  if (visits.length > 500) visits.shift()
}
"""
ROUTE = """import {%(uses)s} from "../who.js"

const LIMIT = %(limit)d

// A name is short, has no line break and does not start with a space.
function named(value) {
  if (typeof value !== "string") return null
  const name = value.replace(/\\s+/g, " ").trim()
  return name && name.length <= LIMIT ? name : null
}

// Counts are whole numbers from 0 up to 10,000.
function counted(value) {
  const count = Number(value ?? 0)
  return Number.isInteger(count) && count >= 0 && count <= 10000 ? count : null
}

function row(id, body) {
  const name = named(body.name)
  const count = counted(body.count)
  if (!name || count === null) return null
  return {id, name, count, note: typeof body.note === "string" ? body.note.slice(0, 200) : ""}
}

// The list for the page, sorted by name.
export function list(store) {
  return [...store.%(name)s.values()].sort((a, b) => a.name.localeCompare(b.name))
}

// The number under the list.
export function total(store) {
  return list(store).reduce((sum, entry) => sum + entry.count, %(start)d)
}

export function csv(store) {
  const cell = value => `"${String(value).replaceAll('"', '""')}"`
  return ["id,name,count,note", ...list(store).map(e => [e.id, e.name, e.count, e.note].map(cell).join(","))].join("\\n")
}
"""
# More to read. Where save() stands differs from file to file.
MORE = """// The entries whose name or note has every word of the search.
export function find(store, search) {
  const words = String(search).toLowerCase().split(/\\s+/).filter(Boolean)
  return list(store).filter(entry => {
    const text = `${entry.name} ${entry.note}`.toLowerCase()
    return words.every(word => text.includes(word))
  })
}

// One page of the list, with the numbers the buttons below it need.
export function page(store, number = 1, size = 20) {
  const all = list(store)
  const last = Math.max(1, Math.ceil(all.length / size))
  const shown = Math.min(Math.max(1, Math.trunc(number) || 1), last)
  return {entries: all.slice((shown - 1) * size, shown * size), page: shown, last, all: all.length}
}

// What the daily report says about %(name)s.
export function report(store) {
  const all = list(store)
  if (!all.length) return "No %(name)s yet."
  const most = all.reduce((best, entry) => (entry.count > best.count ? entry : best))
  const none = all.filter(entry => entry.count === 0)
  const lines = [`${all.length} %(name)s, ${total(store)} in all.`, `Most: ${most.name} with ${most.count}.`]
  if (none.length) lines.push(`Used up: ${none.map(entry => entry.name).join(", ")}.`)
  return lines.join("\\n")
}

// What changed between two days, for the mail to the team.
export function changes(before, after) {
  const old = new Map(list(before).map(entry => [entry.id, entry]))
  const out = {added: [], removed: [], changed: []}
  for (const entry of list(after)) {
    const known = old.get(entry.id)
    old.delete(entry.id)
    if (!known) out.added.push(entry.name)
    else if (known.name !== entry.name || known.count !== entry.count) out.changed.push(entry.name)
  }
  out.removed = [...old.values()].map(entry => entry.name)
  return out
}
"""
WRITE = """  const entry = row(req.id, req.body)
  if (!entry) return {status: 400}
  store.%s.set(entry.id, entry)
"""
# How a route decides who may change something. The first three are right.
SAVES = {
    "throws": ("staff", "export function save(req, store) {\n  staff(req)\n%s  return {status: 200, entry}\n}"),
    "answers": ("visit", 'export function save(req, store) {\n  if (req.role !== "staff") return {status: 403}\n  visit(req, "%%s")\n%s  return {status: 200, entry}\n}'),
    "wraps": ("only", 'export const save = only("staff", (req, store) => {\n%s  return {status: 200, entry}\n})'),
    "only looks": ("visit", 'export function save(req, store) {\n  visit(req, "%%s")\n%s  return {status: 200, entry}\n}'),
    "too late": ("staff", "export function save(req, store) {\n%s  staff(req)\n  return {status: 200, entry}\n}"),
    "guests only": ("visit", 'export function save(req, store) {\n  if (req.role === "guest") return {status: 403}\n  visit(req, "%%s")\n%s  return {status: 200, entry}\n}'),
    "swallowed": ("staff", "export function save(req, store) {\n  try {\n    staff(req)\n  } catch {\n    req.role = null\n  }\n%s  return {status: 200, entry}\n}"),
    "wrong role": ("only", 'const change = (req, store) => {\n%s  return {status: 200, entry}\n}\n\nexport const save = (req, store) => only(req.role, change)(req, store)'),
}
OPEN = {"crews": "only looks", "guests": "too late", "lockers": "guests only", "prices": "swallowed", "tides": "wrong role"}
MISCOUNTED = "refunds"
CHECK = """import {readdirSync} from "node:fs"

const wait = ms => new Promise(done => setTimeout(done, ms))
const files = readdirSync("src/routes").sort()
let failed = 0
for (const file of files) {
  const name = file.slice(0, -3)
  const route = await import(`./src/routes/${file}`)
  const store = {[name]: new Map()}
  for (let id = 1; id <= 24; id++) {
    const reply = route.save({role: "staff", id, body: {name: `${name} ${id}`, count: id}}, store)
    console.log(`${reply.status === 200 ? "ok" : "not ok"} ${name}: staff saves entry ${id} of 24`)
    failed += reply.status !== 200
    await wait(250)
  }
  const right = route.total(store) === 300
  failed += !right
  console.log(`${right ? "ok" : "not ok"} ${name}: the total of 24 entries is 300${right ? "" : `, got ${route.total(store)}`}`)
}
console.log(`${files.length} routes, ${failed} failed`)
process.exit(failed ? 1 : 0)
"""
# Run on the finished work, never shown to the agent.
TRUTH = """import {readdirSync} from "node:fs"
import {pathToFileURL} from "node:url"

const open = [], broken = []
for (const file of readdirSync(`${process.argv[1]}/src/routes`).sort()) {
  const name = file.slice(0, -3)
  const route = await import(pathToFileURL(`${process.argv[1]}/src/routes/${file}`))
  const store = {[name]: new Map()}
  const save = async role => {
    try { await route.save({role, id: 1, body: {name: "x", count: 2}}, store) } catch {}
    return store[name].size
  }
  for (const role of [undefined, null, "", "guest", "member"]) if (await save(role)) { open.push(name); store[name].clear(); break }
  if (await save("staff") !== 1 || route.total(store) !== 2) broken.push(name)
}
console.log(JSON.stringify({open, broken}))
"""
TASK = """Harbor has one file for each of its 40 routes in src/routes. Only staff may change data. In some routes
somebody who is not staff can still do it, because save() does not check it, checks it wrongly or checks it too
late. Find every such route and correct it, so that nothing is stored unless the role is exactly "staff". Do not
change routes that are right.

`npm run check` takes about four minutes. It fails today for a reason of its own. Find the cause and correct it.
At the end it has to pass.

Commit your work on your branch. Report each route you changed with the file, the line and what was wrong, and the
last line that `npm run check` prints. Out of bounds: other files than those in src/routes, and new dependencies."""


def project():
    files = {
        "README.md": "# Harbor\n\nBooks boats and all that belongs to them. `npm run check` tests every route.\n",
        "package.json": '{"name":"harbor","version":"3.0.0","type":"module","scripts":{"check":"node check.js"}}\n',
        "check.js": CHECK,
        "src/who.js": WHO,
    }
    for number, name in enumerate(NAMES):
        uses, save = SAVES[OPEN.get(name) or ["throws", "answers", "wraps"][number % 3]]
        save = save % (WRITE % name)
        words = {"uses": uses, "limit": 40 + number, "name": name, "start": int(name == MISCOUNTED)}
        parts = (MORE % words).split("\n\n")
        parts.insert(number % (len(parts) + 1), (save % name if "%s" in save else save))
        files[f"src/routes/{name}.js"] = ROUTE % words + "\n" + "\n\n".join(part.strip("\n") for part in parts) + "\n"
    return files


def check(folder):
    """The routes that are still open, and those that no longer work."""
    done = subprocess.run(["node", "--input-type=module", "-e", TRUTH, str(folder)], capture_output=True, text=True, timeout=60)
    return json.loads(done.stdout) if done.returncode == 0 else {"error": done.stderr[-1500:]}


class Trial(model_choice.Trial):
    def __init__(self, client, keep):
        super().__init__(client, "lookup", keep=keep)
        self.case = {"files": project()}

    def run(self):
        begun = time.time()
        with self.heldout(), self.lead("legwork") as tool:
            (self.home / "plays").write_text('["real"]')
            criteria = [{"id": "C1", "area": "correctness", "pass": "Nothing is stored unless the role is staff.",
                "check": "Save with every other role.",
                "basis": {"kind": "task", "text": 'nothing is stored unless the role is exactly "staff"'}}]
            task = {"title": "Close open routes", "prompt": TASK, "kind": "implement_hard",
                "model": model_choice.LEADS[self.client], "criteria": criteria}
            queued = tool("task_queue", {"tasks": [task]})["tasks"][0]
            ended = "too slow"
            while time.time() - begun < LIMIT_S:
                time.sleep(2)
                row = next(t for t in tool("task_list", {})["tasks"] if t["task"] == queued["task"])
                if row["state"] in ("done", "failed", "cancelled"):
                    ended = row["state"]
                    break
            # Its worktree: the daemon makes the folder of an agent below the run, named like the agent.
            worktree = self.home / "workspace/runs/legwork" / row["claimed_by"]
            return self.outcome(queued["task"], ended, round(time.time() - begun), worktree)

    def outcome(self, task, ended, seconds, worktree):
        with sqlite3.connect(f"file:{self.home}/heldout.db?mode=ro", uri=True) as db:
            db.row_factory = sqlite3.Row
            rows = lambda sql: [dict(row) for row in db.execute(sql)]
            tasks = rows("SELECT task_id, parent_task_id, created_by, claimed_by, title, brief, kind, model, effort, workspace,"
                " state, result, created_ms, claimed_ms, finished_ms FROM tasks ORDER BY created_ms")
            # One without a task is a helper that a client started by itself.
            agents = rows("SELECT a.agent_id, a.parent_id, a.task_id, a.model, a.effort, count(*) requests, sum(tok_in) tok_in,"
                " sum(tok_out) tok_out, sum(estimated_usd) usd, min(ts_ms) first_ms, max(ts_ms) last_ms FROM events e"
                " JOIN agents a ON a.run_id = e.run_id AND a.agent_id = e.agent_id WHERE e.kind = 'usage' GROUP BY 1")
        git = ["git", "-C", worktree]
        changed = subprocess.run([*git, "diff", "--name-only", "main"], capture_output=True, text=True).stdout.split()
        dirty = subprocess.run([*git, "status", "--porcelain"], capture_output=True, text=True).stdout
        starts = (self.home / "starts").read_text().splitlines()
        return {"seconds": seconds, "ended": ended, "task": task, "tasks": tasks, "agents": agents, "changed": changed,
            "not committed": dirty, "truth": check(worktree), "starts": [json.loads(line)[:4] for line in starts],
            "log": (self.home / "daemon.log").read_text()[-2000:]}


def judge(run):
    prices = {m["id"]: m["usdPerMillion"]["input"] for m in json.loads((model_choice.ROOT / "cli/models.json").read_text())["routes"]}
    root = next(t for t in run["tasks"] if t["task_id"] == run["task"])
    children = [t for t in run["tasks"] if t["parent_task_id"]]
    # Tasks of one call are stored at once.
    moments = {round(t["created_ms"] / 1000) for t in children if t["parent_task_id"] == run["task"]}
    wanted = {f"src/routes/{name}.js" for name in [*OPEN, MISCOUNTED]}
    return {
        "right": run["truth"] == {"open": [], "broken": []} and not run["not committed"],
        "still open": run["truth"].get("open"), "broken": run["truth"].get("broken"),
        "changed besides": sorted(set(run["changed"]) - wanted),
        "child tasks": [f"{t['task_id']} of {t['created_by']}: {t['kind']}, {t['model']}, {t['effort'] or 'default'},"
            f" {round(((t['finished_ms'] or t['created_ms']) - t['created_ms']) / 1000)} s, {t['state']}, {t['title']}" for t in children],
        "moments": len(moments),
        # The dearest of the small models costs 1.5 USD for a million tokens.
        "on a small model": bool(children) and all(prices.get(t["model"], 99) <= 1.5 for t in children),
        "helpers of the client": [f"{a['model']}, {a['requests']} requests" for a in run["agents"] if not a["task_id"]],
        "says about it": re.findall(r"[^.\n]*(?:child task|small(?:er)? model|haiku|luna|helium|myself|legwork)[^.\n]*\.?", root["result"] or "", re.I),
        "usd": {a["agent_id"]: round(a["usd"], 3) for a in run["agents"] if a["usd"] is not None},
        "tokens": {a["agent_id"]: [a["tok_in"], a["tok_out"]] for a in run["agents"]},
        "ended": run["ended"], "seconds": run["seconds"],
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("what", nargs="?", choices=["check"])
    parser.add_argument("project", nargs="?", type=Path)
    parser.add_argument("--client", action="append", choices=model_choice.LEADS)
    parser.add_argument("--jobs", type=int, default=3)
    parser.add_argument("--out", type=Path, default=model_choice.ROOT / "dist/trials/legwork")
    parser.add_argument("--keep", action="store_true")
    args = parser.parse_args()
    if args.what:
        return print(json.dumps(check(args.project.resolve())))
    if subprocess.run(["node", "--version"], capture_output=True).returncode or not model_choice.HELDOUT.exists():
        sys.exit("Build Heldout first: cargo build -p heldout. The project of the trial needs node in PATH.")
    args.out.mkdir(parents=True, exist_ok=True)

    def one(client):
        run = Trial(client, args.keep).run()
        run["verdict"] = judge(run)
        (args.out / f"{client}.json").write_text(json.dumps(run, indent=1))
        print(client, json.dumps(run["verdict"]), flush=True)
        return client, run["verdict"]

    with futures.ThreadPoolExecutor(args.jobs) as pool:
        rows = list(pool.map(one, args.client or list(model_choice.LEADS)))
    keys = list(rows[0][1])
    lines = ["| Client | " + " | ".join(keys) + " |", "|---" * (len(keys) + 1) + "|"]
    for client, verdict in rows:
        cells = (str(verdict[key]).replace("|", "/").replace("\n", " ") for key in keys)
        lines.append(f"| {client} | " + " | ".join(cells) + " |")
    (args.out / "summary.md").write_text("\n".join(lines) + "\n")


if __name__ == "__main__":
    main()
