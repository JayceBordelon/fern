#!/usr/bin/env python3
"""Drive one real macOS test bundle. Uses signed-in clients and consumes quota."""
import argparse
import http.client
import json
import os
from pathlib import Path
import re
import socket
import subprocess
import threading
import time

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("app", type=Path, help="Bundle printed by build-fixture.py --native")
parser.add_argument("output", type=Path, help="Parent of a new private directory per harness")
parser.add_argument("harness", choices=["claude", "codex", "agy"])
parser.add_argument("--first-tool", action="store_true", help="Check the first call without starting a worker")
args = parser.parse_args()
app = args.app.resolve()
if app.name != "Fern Native Test.app" or not app.parent.name.startswith(".chat-test-"):
    parser.error("Build a native test bundle first.")
bin_dir = app / "Contents/MacOS"
os.umask(0o077)
home = args.output.resolve() / args.harness
home.mkdir(parents=True, exist_ok=False)
(home / ".native-test").write_text(str(app.parent / "desktop/src-tauri"))
repo = home / "repo"
repo.mkdir()
(home / "tmp").mkdir()
with socket.socket() as a, socket.socket() as b:
    for sock in (a, b):
        sock.bind(("127.0.0.1", 0))
    http_port, logs_port = (sock.getsockname()[1] for sock in (a, b))
if min(http_port, logs_port) < 49152:
    parser.error("Expected private high ports.")
env = {k: v for k, v in os.environ.items() if not k.startswith(("FERN_", "OTEL_", "GIT_"))}
env.pop("CLAUDECODE", None)
env.update(FERN_HOME=str(home), FERN_WORKSPACE=str(home / "workspace"), TMPDIR=str(home / "tmp"),
           FERN_HTTP_PORT=str(http_port), FERN_OTLP_PORT=str(logs_port), FERN_TEST_HARNESS=args.harness)
daemon_env = env
if args.first_tool:
    # Only the Orchestrator sees signed-in clients. The daemon has no available routes.
    env["FERN_TEST_FIRST_TOOL"] = "1"
    daemon_env = {k: v for k, v in env.items() if k.startswith("FERN_")}
    daemon_env.update(HOME=str(home / "tmp"), TMPDIR=env["TMPDIR"], PATH="/usr/bin:/bin")


def git(*command):
    return subprocess.check_output(["git", *command], cwd=repo, env=env, text=True).strip()


git("init", "-q", "-b", "main")
git("-c", "user.name=Fixture", "-c", "user.email=test@localhost", "-c", "commit.gpgsign=false",
    "-c", "core.hooksPath=/dev/null", "commit", "-qm", "Empty test repository", "--allow-empty")
report = dict(harness=args.harness, http=http_port, otlp=logs_port, turns={})


def save():
    (home / "report.json").write_text(json.dumps(report, indent=2)+"\n")


def stop(process):
    if process and process.poll() is None:
        process.terminate()
        try:
            process.wait(timeout=20)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()


def request(path):
    if daemon.poll() is not None:
        raise RuntimeError("Private engine exited.")
    timeout = 430 if path.startswith("/stream") else 20
    conn = http.client.HTTPConnection("127.0.0.1", http_port, timeout=timeout)
    conn.sock = socket.socket(socket.AF_UNIX)
    conn.sock.settimeout(timeout)
    conn.sock.connect(str(home / "ipc/api.sock"))
    conn.request("GET", path)
    response = conn.getresponse()
    if response.status != 200:
        raise RuntimeError(f"HTTP {response.status} for {path}")
    return response


def check_engine():
    for port in (http_port, logs_port):
        subprocess.run(["lsof", "-nP", "-a", "-p", str(daemon.pid), "-iTCP:"+str(port),
                        "-sTCP:LISTEN"], stdout=subprocess.DEVNULL, check=True)
    return dict(pid=daemon.pid, **json.load(request("/health")))


def children():
    lines = subprocess.check_output(["ps", "-axo", "ppid=,pid=,comm="], text=True)
    return {int(pid): Path(name).name for ppid, pid, name in
            (line.split(None, 2) for line in lines.splitlines() if len(line.split()) >= 3)
            if ppid == str(daemon.pid)}


def stream(run):
    with (home / "stream.ndjson").open("wb") as out, request("/stream?run="+run+"&snapshot=1") as response:
        while line := response.readline():
            if line.strip():
                out.write(line)
                out.flush()


def observe():
    with (home / "webview.ndjson").open("w", buffering=1) as out:
        for line in view.stdout:
            if line.startswith("WEBVIEW "):
                report["webview"] = json.loads(line[8:])
                save()
            if not line.startswith("NATIVE "):
                continue
            event = json.loads(line[7:])
            kind, data = event["type"], event.get("data")
            if kind == "dom":
                if data["name"] in ("question", "final", "peer-light", "peer-dark"):
                    (home / (data["name"]+".html")).write_text(data["html"])
                continue
            print(json.dumps(event, ensure_ascii=False), file=out)
            if kind == "session-event" and data["type"] == "item" and data["item"].get("role") == "activity":
                item = data["item"]
                if report.setdefault("first_tool_id", item["id"]) == item["id"]:
                    report.setdefault("first_tool", item["text"])
                    report["first_tool_status"] = item["status"]
            if kind == "session-event" and data["type"] == "session" and "run" not in report:
                run = data["run"]
                if not re.fullmatch("r[0-9a-f]{32}", run):
                    raise RuntimeError("Invalid run")
                report["run"] = run
                threading.Thread(target=stream, args=(run,), daemon=True).start()
            if kind == "turn":
                report["turns"][str(data)] = children()
                report["connected"] = check_engine()
            if kind in ("turn", "state", "pulse", "card", "peer-frame"):
                print(kind, data, flush=True)
            save()


def verify():
    report["after"] = check_engine()
    report["status"] = json.load(request("/status"))
    report["worktrees"] = git("worktree", "list", "--porcelain")
    report["files"] = {}
    for worker in report["status"]["workers"]:
        path = home / "workspace/runs" / report["run"] / worker["id"]
        name, token = ("pine.txt", "PINE") if worker["harness"] == "claude" else ("iris.txt", "LILAC-718")
        proof = path / name
        report["files"][worker["id"]] = bool(
            "worktree "+str(path)+"\n" in report["worktrees"] and not proof.is_symlink() and
            proof.is_file() and proof.read_text().strip() == token and not (repo / name).exists())
    save()
    assert "failure" not in report["webview"], report["webview"]["failure"]
    assert report["exit"] == 0
    assert report["before"]["pid"] == report["connected"]["pid"] == report["after"]["pid"]
    if args.first_tool:
        name = "fern · task_queue" if args.harness == "codex" else "mcp__fern__task_queue"
        assert report.get("first_tool") == name, report.get("first_tool")
        if args.harness == "claude":
            assert report["first_tool_id"].endswith("/tool-0")
        assert report["first_tool_status"] == "failed", "Expected the isolated daemon to reject the call"
        assert not report["status"]["workers"]
        return
    assert len(report["files"]) == 2 and all(report["files"].values()), "worker proof files"
    with (home / "stream.ndjson").open() as rows:
        mail = {r["msg"]["seq"]: r["msg"] for r in map(json.loads, rows) if "msg" in r}
    copy = next(m for m in mail.values() if "copy_of" in m and "IRIS_MAIL" in m["text"])
    peer = mail[copy["copy_of"]]
    assert peer["kind"] == "question"
    assert (peer["from"], peer["to"]) == (copy["from"], copy["recipient"])
    reply = next(m for m in mail.values() if m.get("re") == peer["seq"] and m["kind"] == "answer")
    assert (reply["to"], reply["from"]) == (peer["from"], peer["to"])
    reply_copy = next(m for m in mail.values() if m.get("copy_of") == reply["seq"])
    for original, note in [(peer, copy), (reply, reply_copy)]:
        assert note["to"] == "lead" and note["kind"] == "note" and note["recipient"] == original["to"]
    for theme in ("light", "dark"):
        assert (home / f"peer-{theme}.png").stat().st_size and (home / f"peer-{theme}.html").is_file()
    answer = next(m for m in mail.values() if m["from"] == "lead" and m["kind"] == "answer")
    question = mail[answer["re"]]
    assert question["kind"] == "question" and question["from"] == answer["to"]
    assert answer["text"] == "LILAC-718"
    report["messages"] = dict(peer=peer["seq"], copy=copy["seq"], reply=reply["seq"],
                              reply_copy=reply_copy["seq"], question=question["seq"],
                              answer=answer["seq"], done={m["from"]: m["seq"] for m in mail.values()
                                                         if m["kind"] == "done" and m["status"] == "idle"})
    assert set(report["messages"]["done"]) == set(report["files"])
    if args.harness == "claude":
        first, second = (report["turns"][i] for i in ["1", "2"])
        assert any("claude" in name.lower() and second.get(pid) == name for pid, name in first.items()), "lead PID"


daemon = view = awake = None
try:
    daemon = subprocess.Popen([bin_dir/"fern", "daemon"], env=daemon_env, cwd=repo, start_new_session=True,
                              stdout=(home/"daemon.log").open("w"), stderr=subprocess.STDOUT)
    report["daemon"] = daemon.pid
    save()
    for _ in range(300):
        if daemon.poll() is not None:
            raise RuntimeError("Private daemon failed. See daemon.log.")
        if (home/"ipc/desktop.sock").is_socket():
            break
        time.sleep(.1)
    report["before"] = check_engine()
    view = subprocess.Popen([bin_dir/"fern-desktop", "--workspace", repo], env=env, cwd=repo,
                            stdout=subprocess.PIPE, stderr=(home/"app.log").open("w"), text=True)
    report["app"] = view.pid
    save()
    print(home, report["before"], flush=True)
    awake = subprocess.Popen(["caffeinate", "-du", "-w", str(view.pid)])
    reader = threading.Thread(target=observe)
    reader.start()
    report["exit"] = view.wait(timeout=420)
    reader.join(5)
    verify()
    print("Passed", args.harness)
finally:
    stop(view)
    stop(awake)
    stop(daemon)
    save()
