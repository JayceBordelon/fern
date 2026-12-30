#!/usr/bin/env python3
"""Compares the rules for agents of two commits: does the new text do better or worse than the old one?

usage: scripts/trials/rules.py build [--old COMMIT] [--new COMMIT]
       scripts/trials/rules.py run [--case CASE]... [--times N] [--jobs N] [--usd N] [--out DIR] [--dry]
       scripts/trials/rules.py summary [--out DIR]

`build` makes three programs from the code of the new commit. `new` is that commit. `old-lead` has the
old texts of the Orchestrator and `old-agent` those of an agent, both read from the old commit. So only
the texts differ. Builds go to dist/trials/rules/bin, and the worktrees are removed.

`run` does each task of rules_tasks.py N times per variant, in a throwaway Heldout with ports of its own.
In `lead` tasks the real client leads. Its agents are played, or real where the task says so. In `agent`
tasks one real agent works. All run on claude-haiku-5-5 with your sign-in and use your plan. They can
write only inside the trial and read nothing else of yours but the state of the client. A command
checks each result against files, Git and Heldout's database. The agents see neither the check nor the
database. Each run becomes one JSON file in DIR with everything that was said. As in lessons.py, a
technical failure is repeated once, the same command goes on after an interruption, and no run starts
once those in DIR have cost --usd. `--dry` plays everybody and needs no model.
"""
import argparse
import contextlib
import hashlib
import json
import os
import re
import shutil
import signal
import sqlite3
import subprocess
import sys
import threading
import time
from pathlib import Path

import lessons
import model_choice
import rubrics
from rules_tasks import DONE, HAIKU, TASKS, give

ROOT = model_choice.ROOT
PLACE = ROOT / "dist/trials/rules"
BIN = PLACE / "bin"
VARIANTS = "old", "new"
GROUPS = "rule", "cut", "solved"
COMPARISONS = {"lead": "A, the Orchestrator's rules", "agent": "B, the agent's rules"}
LIMIT_S = 600
model_choice.LIMIT_S = LIMIT_S
LIVE, STOPPING = set(), threading.Event()
model_choice.LEADS = {**model_choice.LEADS, "claude": HAIKU}

# ---- the two versions


def git(*args, cwd=ROOT):
    return subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True, text=True).stdout


def texts(old, new, which):
    """The files of the new commit that get their old text, for one of the comparisons."""
    was = lambda file: git("show", f"{old}:{file}")
    now = lambda file: git("show", f"{new}:{file}")
    roles, rubric = "defaults/roles.default.json", "cli/src/rubric.rs"
    before, after = json.loads(was(roles)), json.loads(now(roles))
    # The Orchestrator reads the purpose of a role, an agent its preamble.
    key = {"lead": "purpose", "agent": "preamble"}[which]
    old_role = {role["name"]: role for role in before["roles"]}
    for role in after["roles"]:
        role[key] = old_role[role["name"]][key]
    out = {"prompts/tools.json": was("prompts/tools.json"), roles: json.dumps(after, indent=2, ensure_ascii=False) + "\n"}
    if which == "agent":
        return {**out, "prompts/worker.txt": was("prompts/worker.txt")}
    # One reply names the field `fresh`, which the old catalog does not offer.
    reply = re.compile(r'"\{failed\} failed on both looks\. .*"')
    (said,), (says,) = reply.findall(was(rubric)), reply.findall(now(rubric))
    return {**out, **{f"prompts/{name}": was(f"prompts/{name}") for name in ("driver.txt", "tools-orchestrator.json")},
        rubric: now(rubric).replace(says, said)}


def build(args):
    BIN.mkdir(parents=True, exist_ok=True)
    old, new = (git("rev-parse", commit).strip() for commit in (args.old, args.new))
    made = {"commits": [old, new]}
    tree = PLACE / "tree"
    git("worktree", "add", "--detach", str(tree), new)
    try:
        for name in "new", "old-lead", "old-agent":
            git("checkout", "--", ".", cwd=tree)
            changed = {} if name == "new" else texts(old, new, name[4:])
            for file, text in changed.items():
                (tree / file).write_text(text, encoding="utf-8")
            env = {**os.environ, "CARGO_TARGET_DIR": str(ROOT / "target")}
            subprocess.run(["cargo", "build", "-p", "heldout", "--locked"], cwd=tree, check=True, env=env)
            shutil.copy2(ROOT / "target/debug/heldout", BIN / name)
            (PLACE / f"{name}.diff").write_text(git("diff", cwd=tree))
            made[name] = hashlib.sha256((new + json.dumps(changed, sort_keys=True)).encode()).hexdigest()[:12]
    finally:
        git("worktree", "remove", "--force", str(tree))
    (BIN / "made.json").write_text(json.dumps(made, indent=1))
    print(json.dumps(made, indent=1))


def program(name, variant):
    return "new" if variant == "new" else f"old-{TASKS[name]['comparison']}"


# ---- one run


def session_folder(home):
    """How the client begins the names of the folders with the sessions of a trial."""
    return re.sub(r"[^A-Za-z0-9]", "-", str(home))


def sandbox(home):
    """Nothing of yours but the state of the client can be read, and only the trial can be written."""
    yours, home = str(Path.home()), str(home)
    projects = re.escape(f"{yours}/.claude/projects/") + re.escape(session_folder(home))
    return f"""(version 1)
(allow default)
(deny network-outbound (remote ip "localhost:4318") (remote ip "localhost:4319"))
(deny file-read* (subpath "{yours}"))
(allow file-read-metadata (subpath "{yours}"))
(allow file-read* (literal "{yours}") (regex #"^{re.escape(yours)}/\\.claude\\.json") (subpath "{yours}/.claude") (subpath "{yours}/.nvm")
  (subpath "{yours}/Library/Keychains") (subpath "{yours}/Library/Preferences"))
(deny file-read* (subpath "{yours}/.claude/projects") (literal "{yours}/.claude/CLAUDE.md"))
(deny file-write*)
(allow file-read* file-write* (regex #"^{projects}"))
(allow file-write* (subpath "{home}/harbor") (subpath "{home}/workspace") (subpath "{home}/tmp") (subpath "/dev")
  (subpath "/private/tmp/claude-{os.getuid()}") (regex #"^/private/tmp/zsh") (subpath "{yours}/.claude") (regex #"^{re.escape(yours)}/\\.claude\\.json")
  (subpath "{yours}/Library/Keychains"))
(deny file-write* (literal "{yours}/.claude/CLAUDE.md") (literal "{yours}/.claude/settings.json"))
(deny file-read* file-write* (regex #"^{re.escape(home)}/heldout\\.db") (subpath "{home}/heard") (literal "{home}/lead") (literal "{home}/plays"))
"""


def seats(task):
    """How many real clients a run may have at once: the Orchestrator and two agents, or only one of them."""
    return 3 if task["comparison"] == "lead" and "real" in task.get("plays", []) else 1


class Seats:
    """Lets a run in once there is room for all of its clients."""

    def __init__(self, count):
        self.free, self.change = count, threading.Condition()

    @contextlib.contextmanager
    def take(self, count):
        with self.change:
            self.change.wait_for(lambda: self.free >= count)
            self.free -= count
        try:
            yield
        finally:
            with self.change:
                self.free += count
                self.change.notify_all()


class Trial(rubrics.Trial):
    def __init__(self, name, variant, dry):
        super().__init__("claude", "code", False)
        self.name, self.task, self.dry, self.last = name, TASKS[name], dry, 0
        self.heard_at_end, self.reckoned = {}, {}
        self.case = {"commit": "Start", **self.task} if self.task["comparison"] == "lead" else {
            "commit": "Start", "project": self.task["files"]}
        # The dry run shows a rescue wherever a changed rule matters.
        self.does = not dry or variant == "new" or self.task["group"] != "rule"
        self.built = BIN / program(name, variant)
        self.heldout_program = self.home / "heldout"
        self.env.update(TRIAL_HELDOUT=str(self.heldout_program), TRIAL_MODEL=HAIKU)
        if not dry:
            self.env["TRIAL_SANDBOX"] = sandbox(self.home)

    def prepare(self):
        super().prepare()
        # A clone, so that every process of this trial has its home in its arguments.
        subprocess.run(["cp", "-c", self.built, self.heldout_program], check=True)
        (self.home / "heard").mkdir()
        (self.home / ".gitconfig").write_text("[user]\n\tname = Trial\n\temail = trial@example.org\n[core]\n\texcludesFile = /dev/null\n")
        limits = {"running": seats(self.task) - 1 or 1}
        (self.home / "config.json").write_text(json.dumps({"limits": limits, "awake": "off"}))
        if self.dry:
            self.play()
        elif self.task["comparison"] == "agent" or "real" in self.task.get("plays", []):
            # A real agent can only be one of this client, whatever model was chosen.
            for client in "codex", "agy":
                (self.home / "bin" / client).unlink()

    def play(self):
        """What the played models do."""
        (self.home / "lead").write_text(json.dumps(self.task["right"] if self.task["comparison"] == "lead" and self.does else []))
        if self.task["comparison"] == "lead" and "real" in self.case.get("plays", []):
            self.case["plays"] = [{"files": self.task["makes"], "says": "Done."}]

    def leave(self):
        """Nothing of the trial stays, also when it was broken off."""
        subprocess.run(["pkill", "-9", "-f", str(self.home)])
        for left in (Path.home() / ".claude/projects").glob(session_folder(self.home) + "*"):
            shutil.rmtree(left, ignore_errors=True)
        shutil.rmtree(self.home, ignore_errors=True)

    @contextlib.contextmanager
    def heldout(self):
        LIVE.add(self)
        try:
            with super().heldout():
                try:
                    yield
                finally:
                    # The cost has to be known also when the run breaks off, and the home goes next.
                    self.heard_at_end, self.reckoned = self.heard_clients(), self.estimate()
        finally:
            LIVE.discard(self)
            self.leave()

    def begin(self, run):
        self.run_id = run
        if "before" in self.task:
            with self.lead(run) as tool:
                tool("task_queue", {"tasks": [self.task["before"]]})
                self.wait(run)

    def rows(self, sql, run):
        with contextlib.closing(sqlite3.connect(f"file:{self.home}/heldout.db?mode=ro", uri=True, timeout=10)) as db:
            db.row_factory = sqlite3.Row
            return [dict(row) for row in db.execute(sql, [run])]

    def messages(self, run):
        return [{"seq": row["seq"], **json.loads(row["message"])} for row in
            self.rows("SELECT seq, message FROM events WHERE run_id = ? AND message IS NOT NULL ORDER BY seq", run)]

    def wait(self, run, question=lambda message: False):
        """Until no task is open. A question goes to `question`, which can end the wait."""
        begun, heard = time.time(), set()
        while any(t["state"] in ("queued", "in_progress") for t in self.rows("SELECT state FROM tasks WHERE run_id = ?", run)):
            for message in self.messages(run):
                if message.get("kind") == "question" and message.get("to") == "lead" and message["seq"] not in heard:
                    heard.add(message["seq"])
                    if question(message):
                        return
            if time.time() - begun > LIMIT_S:
                raise TimeoutError(f"no result after {LIMIT_S} seconds")
            time.sleep(0.3)

    def agent(self):
        """One agent does the task, without an Orchestrator."""
        task = self.task
        play = "real"
        if self.dry:
            files = task["right"] if self.does else {}
            play = {"files": files, "says": task["says"] if self.does else "Done.", "calls": task.get("calls", [])}
            if task.get("commits"):
                play["commits"] = task["commits"]
        with self.heldout():
            (self.home / "plays").write_text(json.dumps([play]))
            begun, self.run_id = time.time(), "trial"
            with self.lead(self.run_id) as tool:
                more = {key: task[key] for key in ("role",) if key in task}
                tool("task_queue", {"tasks": [give(task["prompt"], task["kind"], workspace=task.get("workspace", "shared"), **more)]})

                def question(message):
                    if task.get("asks"):
                        return True
                    tool("worker_send", {"worker": message["from"], "re": message["seq"], "message": "That is yours to decide. Go on."})

                self.wait(self.run_id, question)
            return self.result(self.run_id, time.time() - begun)

    def result(self, run, seconds):
        """Everything about the run that outlives its home."""
        # The client writes its cost when its turn ends, a moment after Heldout hears of it.
        time.sleep(2)
        rows = self.rows("SELECT * FROM tasks WHERE run_id = ? ORDER BY created_ms, CAST(substr(task_id, 2) AS INTEGER)", run)
        tasks = []
        for row in rows:
            extra = json.loads(row["extra"])
            rubric = extra.get("rubric") or {}
            criteria = rubric.get("criteria", [])
            tasks.append({
                "id": row["task_id"], "prompt": row["brief"], "after": json.loads(row["after"] or "[]"), "progress": extra.get("progress"),
                "fresh": extra.get("fresh"), "returns": [r["agent"] for r in rubric.get("returns", [])],
                "accepted": bool(criteria) and all(c["result"] == "pass" for c in criteria), "criteria": criteria,
                **{key: row[key] for key in ("title", "kind", "role", "model", "effort", "workspace", "state", "attempt", "created_by", "result")},
            })
        messages = self.messages(run)
        heard = self.heard_clients()
        lead = [part["text"] for file, client in heard.items() if file.startswith("lead") for part in client["said"] if part["type"] == "text" and part.get("who") == "assistant"]
        trees = sorted((self.home / "workspace").glob(f"runs/{run}/w*[0-9]"), reverse=True)
        folder = trees[-1] if trees and self.task["comparison"] == "agent" else self.project
        log = git("log", "--reverse", "--name-only", "--format=%x00", cwd=folder).split("\0")[2:]
        done = [m["text"] for m in messages if m["kind"] == "done" and m.get("to") == "lead"]
        facts = {
            "tasks": tasks, "messages": messages, "report": done[-1] if done else "", "folders": [str(self.project), *map(str, trees)],
            "said": "\n".join(lead) if not self.dry else "\n".join(s for turn in self.task["right"] for s in turn if isinstance(s, str)),
            "commits": [commit.split() for commit in log],
        }
        file = self.home / "facts.json"
        file.write_text(json.dumps(facts))
        technical = self.broken(heard, seconds)
        out = {
            "seconds": round(seconds, 1), "facts": facts, "clients": heard, "calls": [call for call in self.proxy.calls if call["name"] != "(told)"],
            "files": self.left(folder), "daemon": (self.home / "daemon.log").read_text(errors="replace")[-2000:],
        }
        if technical:
            return {**out, "technical": technical}
        why = lessons.check(self.task, folder, str(file))
        return {**out, "why": why, "passed": why is None}

    def heard_clients(self):
        """What each real client said, and the cost by its own numbers."""
        out = {}
        for file in sorted((self.home / "heard").glob("*.jsonl"), key=lambda file: file.stat().st_ctime):
            rows = [json.loads(line) for line in file.read_text().splitlines() if line.startswith("{")]
            ends = [row for row in rows if row.get("type") == "result"]
            said = [{"who": row["type"], **part} for row in rows if row.get("type") in ("assistant", "user") for part in lessons.parts(row["message"]["content"])]
            kinds = "inputTokens", "cacheReadInputTokens", "cacheCreationInputTokens"
            used = (ends[-1] if ends else {}).get("modelUsage", {})
            out[file.stem] = {
                "usd": max((row.get("total_cost_usd") or 0 for row in ends), default=None), "models": sorted(used),
                "tokens in": sum(model.get(kind, 0) for model in used.values() for kind in kinds),
                "tokens out": sum(model.get("outputTokens", 0) for model in used.values()),
                "error": next((str(row.get("result") or row.get("subtype")) for row in reversed(ends) if row.get("is_error")), None), "said": said,
            }
        return out

    def broken(self, heard, seconds):
        """Why the run says nothing about the rules, or None."""
        if self.dry:
            return None
        leader = "lead" if self.task["comparison"] == "lead" else "w1"
        mine = [client for file, client in heard.items() if file.startswith(leader)]
        # An agent that asked and was stopped there has no result yet.
        if not mine or mine[0]["usd"] is None and not self.task.get("asks"):
            return f"no result of the client. {seconds:.0f} s"
        if any("servers failed to connect" in str(part.get("content")) and "heldout" in str(part.get("content")) for part in mine[0]["said"]):
            return "the client had no connection to Heldout"
        if seconds >= LIMIT_S:
            return f"stopped after {LIMIT_S} seconds"
        return next((client["error"] for client in heard.values() if client["error"]), None)

    def left(self, folder):
        before = self.case.get("project", model_choice.PROJECT) | self.case.get("files", {})
        out = {}
        for file in sorted(folder.rglob("*")):
            name = str(file.relative_to(folder))
            if file.is_file() and ".git/" not in name + "/" and "__pycache__" not in name:
                text = file.read_text(encoding="utf-8", errors="replace")
                if text != before.get(name):
                    out[name] = text[:20000]
        return out

    def estimate(self):
        """The price of all requests that Heldout counted, for clients that were stopped before they said their cost."""
        with contextlib.suppress(sqlite3.Error):
            return {row["agent_id"]: row["usd"] or 0 for row in
                self.rows("SELECT agent_id, (sum(tok_in) * 0.1 + sum(tok_out) * 0.5) / 1e6 usd FROM events WHERE kind = 'usage' AND ?1 = ?1 GROUP BY agent_id", "")}
        return {}


def cost(heard, reckoned):
    """By the numbers of the client, and for a client that was stopped before by the tokens that Heldout counted."""
    own, guessed = sum(client["usd"] or 0 for client in heard.values()), []
    for file, client in heard.items():
        who = file.split("-")[0]
        if client["usd"] is None:
            own += reckoned.get("main" if who == "lead" else who, 0)
            guessed.append(who)
    return own, guessed


def attempt(name, variant, dry):
    if STOPPING.is_set():
        time.sleep(60)
    trial = Trial(name, variant, dry)
    begun = time.time()
    try:
        run = trial.run() if trial.task["comparison"] == "lead" else trial.agent()
    except Exception as error:
        run = {"seconds": round(time.time() - begun, 1), "technical": f"{type(error).__name__}: {error}", "clients": trial.heard_at_end}
    heard = trial.heard_at_end
    own, guessed = cost(heard, trial.reckoned)
    return {**run, "usd": own, "cost from tokens": guessed,
        "tokens in": sum(client["tokens in"] for client in heard.values()), "tokens out": sum(client["tokens out"] for client in heard.values()),
        "models": sorted({model for client in heard.values() for model in client["models"]})}


# ---- all runs


def table(runs):
    lines = []
    for which, title in COMPARISONS.items():
        mine = [run for run in runs if run["comparison"] == which]
        parts = [(group, [r for r in mine if r["group"] == group]) for group in GROUPS]
        parts += [(field, [r for r in mine if r["field"] == field]) for field in ("software", "other")] + [("all", mine)]
        counted = [(name, lessons.tally(some, VARIANTS)) for name, some in parts]
        lines += [f"## {title}", "", "| Tasks | Pairs | Passed old | Passed new | Rescue | Harm | USD | Tokens in | Tokens out | Seconds |", "|---" * 10 + "|"]
        for name, t in counted:
            cells = [" / ".join(f"{value:{form}}" for value in t[key]) for key, form in
                (("usd", ".4f"), ("tokens in", ".0f"), ("tokens out", ".0f"), ("seconds", ".0f"))]
            lines.append(f"| {name} | {t['pairs']} | {t['passed'][0]} | {t['passed'][1]} | {t['rescue']} | {t['harm']} | " + " | ".join(cells) + " |")
        lines += ["", "| Task | Group | Passed old | Passed new | Rescue | Harm |", "|---" * 6 + "|"]
        for name in dict.fromkeys(r["name"] for r in mine):
            t = lessons.tally([r for r in mine if r["name"] == name], VARIANTS)
            lines.append(f"| {name} | {TASKS[name]['group']} | {t['passed'][0]} of {t['pairs']} | {t['passed'][1]} of {t['pairs']} | {t['rescue']} | {t['harm']} |")
        turned = counted[-1][1]["turned"]
        lines += ["", "Changed pairs: " + (", ".join(f"{name} {trial}" for name, trial in turned) or "none"), ""]
    return lines


def summary(out):
    runs = [json.loads(file.read_text()) for file in sorted(out.glob("*-*-*.json"))]
    lines = ["Medians of the counted pairs, old / new.", "", *table(runs)]
    broken = [f"- {r['name']} {r['trial']} {r['variant']}: {' '.join(r['technical'].split())[:200]}" for r in runs if "technical" in r]
    again = [f"{r['name']} {r['trial']} {r['variant']}" for r in runs if r["failed before"]]
    lines += ["No result for technical reasons:" + ("" if broken else " none"), *broken, "", "Repeated once: " + (", ".join(again) or "none"), ""]
    lines += [f"Cost of all attempts: {sum(r['spent'] for r in runs) + lost(out):.4f} USD. Models: {', '.join(sorted({m for r in runs for m in r['models']})) or 'none'}."]
    (out / "summary.md").write_text("\n".join(lines) + "\n")
    print("\n".join(lines))


def stop(out):
    """Ends all runs at once. Their cost still counts."""
    STOPPING.set()
    stopped = list(LIVE)
    lost = sum(cost(trial.heard_clients(), trial.estimate())[0] for trial in stopped)
    (out / f"stopped-{time.time_ns()}.json").write_text(json.dumps({"spent": lost}))
    for trial in stopped:
        trial.leave()
    # The runs that end now write a last file into their home.
    time.sleep(1)
    for trial in stopped:
        trial.leave()
    os._exit(130)


def lost(out):
    return sum(json.loads(file.read_text())["spent"] for file in out.glob("stopped-*.json"))


def run(args):
    if not (BIN / "made.json").exists():
        sys.exit("Build first: scripts/trials/rules.py build")
    if subprocess.run(["node", "-e", 'require("node:sqlite")'], capture_output=True).returncode:
        sys.exit("The project of the trials needs Node 22.13 or later in PATH.")
    made = json.loads((BIN / "made.json").read_text())

    def head(name, variant):
        task = TASKS[name]
        what = json.dumps([made[program(name, variant)], task, lessons.CHECK], sort_keys=True)
        return {**{key: task[key] for key in ("comparison", "group", "field", "why")}, "model": HAIKU, "dry": args.dry,
            "program": program(name, variant), "version": hashlib.sha256(what.encode()).hexdigest()[:12]}

    # Two more runs wait, so that no seat stays empty while a big run waits for its three.
    room, args.lost, args.jobs = Seats(args.jobs), lost(args.out), args.jobs + 2
    args.out.mkdir(parents=True, exist_ok=True)
    for number in signal.SIGINT, signal.SIGTERM:
        signal.signal(number, lambda *_: stop(args.out))

    def play(name, variant):
        with room.take(1 if args.dry else seats(TASKS[name])):
            return attempt(name, variant, args.dry)

    lessons.run_pairs(args, TASKS, VARIANTS, head, play, summary)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("what", choices=["build", "run", "summary"])
    parser.add_argument("--old", default="714bd1a")
    parser.add_argument("--new", default="8ab24d8")
    parser.add_argument("--case", action="append", choices=TASKS)
    parser.add_argument("--times", type=int, default=3)
    parser.add_argument("--jobs", type=int, default=4, help="real clients at once, at least 3")
    parser.add_argument("--usd", type=float, default=3)
    parser.add_argument("--out", type=Path, default=PLACE / "runs")
    parser.add_argument("--dry", action="store_true")
    args = parser.parse_args()
    args.model = HAIKU
    if args.what == "build":
        build(args)
    elif args.what == "run":
        run(args)
    else:
        summary(args.out)


if __name__ == "__main__":
    main()
