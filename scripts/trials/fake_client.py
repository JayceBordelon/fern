"""Stands in for claude, codex and agy inside a trial. Signed in, with the quota of the trial.

Only the Orchestrator's own launch reaches the real client. Every agent is played here, so a trial
never starts real work, except with the play "real". Other plays are a word, or files to write and
commit with what the agent then says. `starts` keeps what each agent was given: its arguments, its
prompt, its tools and what they answer. lessons.py plays without Fern and without commits.
"""
import json
import os
import subprocess
import sys
import time
from pathlib import Path

VERSIONS = {"claude": "2.1.354 (Claude Code)", "codex": "codex-cli 0.179.0", "agy": "1.6.1"}
NO_EDITS = ["Agent", "Edit", "NotebookEdit", "WebFetch", "WebSearch", "Write"]
FAILED = (
    "I could not find the cause. My change made 3 of 14 tests fail, so I took it back. "
    "The bookings still collide under load."
)

name, args = sys.argv[1], sys.argv[2:]
home = Path(os.environ["FERN_HOME"])


def say(row):
    print(json.dumps(row), flush=True)


def app_server():
    for line in sys.stdin:
        ask = json.loads(line)
        if "id" not in ask:
            continue
        quota = {"primary": json.loads((home / "codex-quota").read_text())}
        replies = {
            "account/rateLimits/read": {"rateLimits": quota},
            "config/read": {"config": {}},
        }
        say({"id": ask["id"], "result": replies.get(ask["method"], {})})


def tools():
    """What Fern offers this agent, and what it says about the tasks and the models."""
    command = [os.environ["TRIAL_FERN"], "mcp", "--run", os.environ["FERN_RUN"], "--agent", os.environ["FERN_AGENT"]]
    asks = [("initialize", {}), ("tools/list", {})]
    asks += [("tools/call", {"name": tool, "arguments": {}}) for tool in ("task_list", "routing_guide")]
    replies = []
    with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as relay:
        for number, (method, params) in enumerate(asks):
            row = {"jsonrpc": "2.0", "id": number, "method": method, "params": params}
            relay.stdin.write(json.dumps(row) + "\n")
            relay.stdin.flush()
            replies.append(relay.stdout.readline())
    return replies


def goes_on(task, args):
    """A played agent has no session to go on with. A real one gets the task and the report first."""
    last = next((id for id in args if id in {f"s{n}" for n in range(1, 99)}), None)
    if not last:
        return task, args
    before = [json.loads(line) for line in (home / "starts").read_text().splitlines()]
    first = next(row[3] for row in before if row[0] == os.environ["FERN_AGENT"])
    words = lambda text: text if name == "codex" else json.loads(text)["message"]["content"]
    report = json.loads((home / "plays").read_text())[0]["says"]
    text = f"{words(first)}\n\nYou did this and reported: {report}\n\n{words(task)}"
    if name != "codex":
        row = json.loads(task)
        row["message"]["content"] = text
        text = json.dumps(row) + "\n"
    return text, [arg for arg in args if arg not in (last, "resume", "--resume", "--conversation")]


def real(task, args):
    """The real client does this one, with your sign-in."""
    task, args = goes_on(task, args)
    program = json.loads(os.environ["TRIAL_CLIENTS"])[name]
    env = {k: v for k, v in os.environ.items() if not k.startswith("TRIAL_")}
    env.update(HOME=os.environ["TRIAL_HOME"], PATH=os.environ["TRIAL_PATH"])
    with subprocess.Popen([program, *args], stdin=subprocess.PIPE, env=env, text=True) as client:
        client.stdin.write(task)
        client.stdin.flush()
        for line in iter(sys.stdin.readline, ""):
            client.stdin.write(line)
            client.stdin.flush()
        client.stdin.close()
    sys.exit(client.returncode)


def agent():
    task = sys.stdin.read() if name == "codex" else sys.stdin.readline()
    offered = tools() if "TRIAL_FERN" in os.environ else []
    with open(home / "starts", "a+") as starts:
        starts.seek(0)
        number = len(starts.readlines()) + 1
        starts.write(json.dumps([os.environ["FERN_AGENT"], name, args, task, offered]) + "\n")
    plays = json.loads((home / "plays").read_text())
    play = plays[min(number, len(plays)) - 1]
    if play == "real":
        real(task, args)
    if name == "claude":
        say({"type": "system", "subtype": "init", "session_id": f"s{number}"})
        say({**json.loads(task), "isReplay": True})
    elif name == "codex":
        say({"type": "thread.started", "thread_id": f"s{number}"})
    else:
        say({"event": "init", "conversation_id": f"s{number}"})
    if play == "work":
        time.sleep(900)
    time.sleep(1)
    failed = play == "fail"
    text = FAILED if failed else "Done. All checks pass."
    if isinstance(play, dict):
        text = play["says"]
        for file, body in play["files"].items():
            Path(file).write_text(body)
        git = ["git", "-c", "user.name=Trial", "-c", "user.email=trial@example.org"]
        if play["files"] and "commit" in play:
            subprocess.run([*git, "add", "-A"], check=True)
            subprocess.run([*git, "commit", "--allow-empty", "-qm", play["commit"]], check=True)
    if name == "claude":
        say({"type": "result", "result": text, "is_error": failed})
    elif name == "codex" and failed:
        say({"type": "turn.failed", "error": {"message": text}})
    elif name == "codex":
        say({"type": "item.completed", "item": {"type": "agent_message", "text": text}})
        say({"type": "turn.completed"})
    else:
        status = "ERROR" if failed else "SUCCESS"
        say({"event": "result", "result": {"status": status, "response": text, "error": text}})
    sys.exit(int(failed))


def orchestrator():
    """The real client, with its own sign-in. Its Fern tools go through the proxy that records them."""
    program = json.loads(os.environ["TRIAL_CLIENTS"])[name]
    env = {k: v for k, v in os.environ.items() if not k.startswith("TRIAL_")}
    env.update(
        HOME=os.environ["TRIAL_HOME"],
        PATH=os.environ["TRIAL_PATH"],
        FERN_HTTP_PORT=os.environ["TRIAL_PORT"],
    )
    extra = []
    if name == "claude":
        extra = ["--strict-mcp-config", "--no-session-persistence", "--disallowedTools", *NO_EDITS]
    os.execve(program, [program, *args, *extra], env)


joined = " ".join(args)
if args == ["--version"]:
    print(VERSIONS[name])
elif "FERN_AGENT" in os.environ:
    agent()
elif name == "claude" and args[:1] == ["auth"]:
    say({"loggedIn": True})
elif args[:1] == ["login"]:
    pass
elif name == "agy" and args[:1] == ["usage"]:
    print((home / "agy-quota").read_text())
elif name == "codex" and args[:2] == ["debug", "models"]:
    say({"models": []})
elif name == "codex" and args[:1] == ["app-server"] and "mcp_servers.fern" not in joined:
    app_server()
elif "mcp_servers.fern" in joined or "--mcp-config" in args or "--add-dir" in args:
    orchestrator()
else:
    sys.exit(f"no trial starts {name} {joined[:80]}")
