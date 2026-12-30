#!/usr/bin/python3
"""Deterministic, offline stdio stand-in for the three chat transports."""
import json
import os
import re
import select
import subprocess
import sys
import time
from pathlib import Path

driver = Path(sys.argv[0]).name
if sys.argv[1:] == ["--version"]:
    print("2.1.354 (Claude Code)" if driver == "claude" else "2.1.354")
    sys.exit(0)
if sys.argv[1:2] == ["auth"]:
    print('{"loggedIn":true}')
    sys.exit(0)
if "--no-session-persistence" in sys.argv and "--system-prompt" in sys.argv:
    # One answer without tools: joins the messages it gets. Files in HELDOUT_HOME hold it back or make it fail.
    home, messages = Path(os.environ["HELDOUT_HOME"]), json.load(sys.stdin)["messages"]
    asked = dict(args=sys.argv[1:], messages=messages, files=os.listdir())
    (home / "joined.json").write_text(json.dumps(asked))
    while (home / "join-waits").exists():
        time.sleep(0.02)
    failed = (home / "join-fails").exists()
    result = "Usage limit reached" if failed else " and ".join(message["text"] for message in messages)
    print(json.dumps(dict(type="result", subtype="success", is_error=failed, result=result)))
    sys.exit(0)
thread = {"codex": "00000000-0000-4000-a000-000000000001", "claude": "00000000-0000-4000-a000-000000000002",
          "agy": "00000000-0000-4000-a000-000000000003"}[driver]
turn = 0
live = False
tool = None

class Lines:
    """Standard input by line, which can also say whether a line is waiting."""
    def __init__(self):
        self.rest = b""
    def readline(self):
        while True:
            while b"\n" not in self.rest:
                chunk = os.read(0, 65536)
                if not chunk:
                    line, self.rest = self.rest, b""
                    return line.decode()
                self.rest += chunk
            line, _, self.rest = self.rest.partition(b"\n")
            if b'"get_context_usage"' not in line:
                return line.decode() + "\n"
            # Claude Code 2.1.354 says how full the chat is whenever it is asked.
            answer = dict(request_id=json.loads(line)["request_id"],subtype="error",error="Unknown request")
            if Path("usage").exists():
                answer.update(subtype="success",response=dict(totalTokens=int(Path("usage").read_text()),
                              autoCompactThreshold=967000,isAutoCompactEnabled=True))
            send(dict(type="control_response",response=answer))
    def __iter__(self):
        return self
    def __next__(self):
        line = self.readline()
        if not line:
            raise StopIteration
        return line
    def waiting(self, seconds):
        return b"\n" in self.rest or bool(select.select([0], [], [], max(0, seconds))[0])

sys.stdin = Lines()
# A test that makes this pipe ends each wait itself, with a word on the pipe. Nothing then sleeps.
gate = os.open("gate", os.O_RDWR) if Path("gate").exists() else None
review = None
total_usage = {}

def send(data):
    # Always split a multibyte character across writes when present.
    buf = (json.dumps(data, ensure_ascii=False) + "\n").encode()
    middle = max(1, buf.find("🧭".encode()) + 1)
    os.write(1, buf[:middle])
    os.write(1, buf[middle:])

def event(method, **params):
    global live
    live = live and method != "turn/completed"
    send({"method": method, "params": {"threadId": thread, **params}})

def read(content):
    # A message is plain text or a list of parts. Images can travel alone.
    parts = [dict(type="text", text=content)] if isinstance(content, str) else content
    images = sum(part["type"] == "image" for part in parts)
    return "".join(part.get("text", "") for part in parts) or f"Saw {images} image"

PROPOSAL = dict(server="fixture", operation="get_issue", resource="abc", arguments={"id":"abc"})

SERVER = "heldout"
HANDOFF = f"mcp__{SERVER}__handoff"
SHOW = f"mcp__{SERVER}__show"
RECORDED = Path(__file__).resolve().with_name("agy-tools.jsonl")
VIEW = dict(agent="w2", path="src/main.rs", view="file", line=5, end_line=9)

def selected(value):
    explicit = "install a package\n\nMy saved notes:\n- Use pnpm for package installs."
    return "Selected pnpm" if value == explicit else "Selected default"

def echo(content, name, client=None):
    # Codex repeats a message once the turn takes it in.
    item = dict(type="userMessage", id=f"{turn}-{name}", content=content, clientId=client)
    for state in ("started", "completed"):
        event("item/"+state, turnId=str(turn), item=item)

def hold():
    # A tool that keeps running unless the whole process group is stopped.
    return subprocess.Popen(["/bin/sleep", "60"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL)

def crash(*result):
    print("old detail", "x" * 100000, file=sys.stderr)
    print("Sign-in failed API_KEY=PRIVATE", file=sys.stderr, flush=True)
    # The driver waits 250 ms for the exit after a failed result, so nothing slow may follow it.
    for row in result:
        send(row)
    # What it was writing when it ended.
    os.write(1,b'{"half a')
    os._exit(17)

def done(message):
    event("item/completed",item={"type":"agentMessage","id":str(turn),"text":message})
    event("item/agentMessage/delta",itemId=str(turn),delta="late duplicate")
    event("item/agentMessage/delta",itemId="stale",turnId="wrong",delta="wrong turn")
    event("turn/completed", turn={"id":str(turn),"status":"completed"})

# Synthetic workspace. Commands, outputs and usage are all fixture data.
CHECK = "I’ll check how `slugify` handles whitespace and run the three slug tests."
TEST = "python3 -m unittest tests.test_slug"
OUTPUT = "Ran 3 tests in 0.012s\n\nOK\n"
CODE = 'def slugify(title):\n    return "-".join(title.lower().split())'
ANSWER = f"""### Slug tests passed 🧭

**All 3 cases passed.** In `src/slug.py`, `split()` trims the ends and groups consecutive spaces.

```python
{CODE}
```

| Title | Slug |
| --- | --- |
| `Red Heldout` | `red-heldout` |
| `  Red   Heldout  ` | `red-heldout` |
| Only spaces | `""` |

No files changed."""

now_ms = 1800000000000

def pause(ms):
    global now_ms
    if gate is None:
        time.sleep(ms / 1000)
    now_ms += ms

def told():
    """The next word of the test, once it comes."""
    return os.read(gate, 64).decode().strip()

def chunks(text):
    for i in range(0, len(text), 9):
        yield text[i:i+9]
        pause(52)

def codex_turn(status, error=None):
    return dict(id=str(turn), clientTurnId=None, rootTurnId=None, items=[], itemsView="notLoaded",
                status=status, error=error, startedAt=None, completedAt=None, durationMs=None)

def start(item):
    event("item/started", turnId=str(turn), item=item, startedAtMs=now_ms)
    return item

def complete(item, **updates):
    event("item/completed", turnId=str(turn), item={**item, **updates}, completedAtMs=now_ms)

def codex_text(text, phase="final_answer"):
    item = start(dict(type="agentMessage", id=f"{turn}-{phase}", phase=phase, text="",
                      moderation=None, memoryCitation=None, delivery=None, questions=None))
    for part in chunks(text):
        event("item/agentMessage/delta", turnId=str(turn), itemId=item["id"], delta=part)
    complete(item, text=text)

def test_command():
    return start(dict(type="commandExecution", id=f"{turn}-test", command=TEST, cwd="/demo/site",
                      status="inProgress", source="agent", commandActions=[], pluginId=None,
                      scriptPath=None, processId=None, aggregatedOutput=None, exitCode=None, durationMs=None))

def passed(test, ms):
    event("item/commandExecution/outputDelta", turnId=str(turn), itemId=test["id"], delta=OUTPUT)
    complete(test, status="completed", aggregatedOutput=OUTPUT, exitCode=0, durationMs=ms)

def codex_usage(inputs, outputs, cached=0, reasoning=0):
    usage = dict(inputTokens=inputs, cachedInputTokens=cached, cacheWriteInputTokens=0,
                 outputTokens=outputs, reasoningOutputTokens=reasoning, totalTokens=inputs+outputs)
    for key, count in usage.items():
        total_usage[key] = total_usage.get(key, 0) + count
    event("thread/tokenUsage/updated", turnId=str(turn),
          tokenUsage=dict(last=usage, total=total_usage, modelContextWindow=128000))

def codex_demo():
    def plan(inspect, verify):
        event("turn/plan/updated", turnId=str(turn), explanation=None, plan=[
            dict(step="Inspect the slug helper", status=inspect),
            dict(step="Verify whitespace cases", status=verify)])

    thinking = start(dict(type="reasoning", id=f"{turn}-thinking", summary=[], content=[]))
    pause(850)
    complete(thinking)
    plan("inProgress", "pending")
    codex_text(CHECK, "commentary")
    codex_usage(640, 96, reasoning=64)
    read = start(dict(type="mcpToolCall", id=f"{turn}-read", server="workspace", tool="read_file",
                      arguments={"path":"src/slug.py"}, status="inProgress", readOnlyHint=True,
                      environmentId=None, appContext=None, mcpAppUi=None, pluginId=None,
                      result=None, error=None, durationMs=None))
    pause(300)
    test = test_command()
    event("item/mcpToolCall/progress", turnId=str(turn), itemId=read["id"], message="Reading src/slug.py")
    pause(600)
    complete(read, status="completed", durationMs=900,
             result=dict(content=[dict(type="text", text=CODE)], structuredContent=None, _meta=None))
    plan("completed", "inProgress")
    pause(800)
    passed(test, 1400)
    plan("completed", "completed")
    codex_text(ANSWER)
    codex_usage(896, 160, cached=512)
    event("turn/completed", turn=codex_turn("completed"))

def codex_review(test, allow):
    if allow:
        pause(650)
        passed(test, 650)
        codex_text("**3 tests passed** in `tests.test_slug`. The whitespace cases are covered.")
    else:
        complete(test, status="declined")
        codex_text("I skipped the test run. The whitespace cases are still unverified.")
    event("turn/completed", turn=codex_turn("completed"))

def codex_retry():
    error = dict(message="Server busy. Retrying once…", codexErrorInfo="serverOverloaded",
                 additionalDetails=None, misalignment=None)
    event("error", turnId=str(turn), willRetry=True, error=error)
    pause(1500)
    error["message"] = "The server is still busy. Send another message to continue."
    event("turn/completed", turn=codex_turn("failed", error))

def claude_demo():
    def stream(kind, **fields):
        send(dict(type="stream_event", session_id=thread, event=dict(type=kind, **fields)))

    def text_block(index, text):
        stream("content_block_start", index=index, content_block=dict(type="text", text=""))
        for part in chunks(text):
            stream("content_block_delta", index=index, delta=dict(type="text_delta", text=part))
        stream("content_block_stop", index=index)

    stream("message_start", message={"id":"check"})
    stream("content_block_start", index=0, content_block=dict(type="thinking", thinking=""))
    pause(850)
    stream("content_block_stop", index=0)
    text_block(1, CHECK)
    read = dict(type="tool_use", id="read", name="Read", input={"file_path":"/demo/site/src/slug.py"})
    test = dict(type="tool_use", id="test", name="Bash", input={"command":TEST})
    for block in (dict(type="text", text=CHECK), read, test):
        send(dict(type="assistant", message=dict(id="check", content=[block])))
    pause(900)
    send(dict(type="user", message=dict(content=[dict(type="tool_result", tool_use_id="read", content=CODE)])))
    send(dict(type="tool_progress", session_id=thread, tool_use_id="test", tool_name="Bash",
              parent_tool_use_id=None, elapsed_time_seconds=1))
    pause(800)
    send(dict(type="user", message=dict(content=[dict(type="tool_result", tool_use_id="test", content=OUTPUT)])))
    stream("message_start", message={"id":"answer"})
    text_block(0, ANSWER)
    send(dict(type="assistant", message=dict(id="answer", content=[dict(type="text", text=ANSWER)])))
    send(dict(type="result", session_id=thread, subtype="success", result=ANSWER, is_error=False,
              usage=dict(input_tokens=1024, cache_read_input_tokens=512, cache_creation_input_tokens=0,
                         output_tokens=256)))

def agy_demo():
    def step(index, kind, state, **fields):
        send(dict(event="step_update", step_update=dict(conversation_id=thread, step_index=index,
                  step_type=kind, state=state, **fields)))

    def message(index, text, inputs, outputs):
        for part in chunks(text):
            step(index, "agent_response", "ACTIVE", text_delta=part)
        step(index, "agent_response", "DONE", text_delta=text,
             usage=dict(input_tokens=inputs, output_tokens=outputs))

    step(1, "thinking", "ACTIVE")
    pause(850)
    step(1, "thinking", "DONE")
    message(2, CHECK, 640, 96)
    step(3, "tool", "ACTIVE", tool_name="view_file")
    pause(300)
    step(4, "tool", "ACTIVE", tool_name="run_command")
    pause(600)
    step(3, "tool", "DONE", tool_name="view_file")
    pause(800)
    step(4, "tool", "DONE", tool_name="run_command")
    message(5, ANSWER, 896, 160)
    send(dict(event="result", result=dict(status="SUCCESS", conversation_id=thread, response=ANSWER)))

# An Orchestrator and its agent, who use Heldout's own tools as a real client does.
JOB = "Change the greeting in greeting.txt. Ask for the name first."

class Heldout:
    """The relay to Heldout's tools, started from what Heldout put into the arguments."""
    def __init__(self):
        if driver == "codex":
            own = dict(arg.split("=", 1) for arg in sys.argv if arg.startswith("mcp_servers.heldout."))
            command, args = (json.loads(own["mcp_servers.heldout."+key]) for key in ("command", "args"))
        else:
            server = json.loads(sys.argv[sys.argv.index("--mcp-config")+1])["mcpServers"]["heldout"]
            command, args = server["command"], server["args"]
        self.relay = subprocess.Popen([command, *args], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
    def __call__(self, name, **arguments):
        call = dict(jsonrpc="2.0", id=1, method="tools/call", params=dict(name=name, arguments=arguments))
        print(json.dumps(call), file=self.relay.stdin, flush=True)
        result = json.loads(self.relay.stdout.readline())["result"]
        assert not result.get("isError"), result
heldout = None

def lead(value):
    """What the Orchestrator does with a message, and what it says then. None if it is not for a crew."""
    global heldout
    wrote = re.search(r"^(w\d+) · .* · (question|done).* · #(\d+)", value, re.M)
    reply = re.match(r"> .* (w\d+) asks \(#(\d+)\)\n(?:> .*\n)+\n(.*)", value)
    if not (value == "crew" or wrote or reply):
        return None
    heldout = heldout or Heldout()
    if value == "crew":
        named = {"id": "C1", "area": "correctness", "pass": "The greeting names the person.",
                 "check": "Read greeting.txt.", "basis": dict(kind="task", text="Change the greeting")}
        heldout("task_queue", tasks=[dict(title="Fix the greeting", prompt=JOB, kind="implement",
                                       model="claude-sonnet-5-6", workspace="own", criteria=[named])])
        return "An agent fixes the greeting."
    if reply:
        heldout("worker_send", worker=reply[1], re=int(reply[2]), message=reply[3])
        return "The agent has your answer."
    if wrote[2] == "question":
        heldout("refer_to_user", agent=wrote[1], seq=int(wrote[3]))
        return "The agent needs a name from you."
    heldout("task_grade", task="t1", grades=[dict(id="C1", result="pass", evidence="greeting.txt names Ada")])
    return "The greeting is fixed."

def switch(value):
    """How a change of the model ends for this client, and what it says. None for any other message."""
    home = Path(os.environ.get("HELDOUT_HOME", "."))
    if value.startswith("The user has chosen "):
        part, said = "brief", "The port is 90. The key is ghp_abcdefghijklmnop1234."
    elif value.startswith('<heldout source="switch">'):
        part, said = "start", f"{driver} leads now."
    else:
        return None
    # Files in HELDOUT_HOME hold it back or make it fail.
    with open(home / f"{part}.txt", "a") as log:
        log.write(value + "\n")
    while (home / f"{part}-waits").exists():
        time.sleep(0.02)
    failed = (home / f"{part}-fails").exists()
    return ("Usage limit reached" if failed else said), failed

for line in sys.stdin:
    request = json.loads(line)
    method = request.get("method")
    p = request.get("params", {})
    rid = request.get("id")
    def reply(result):
        send({"id":rid,"result":result})
    if driver == "codex":
        if method == "initialize":
            reply({"userAgent":"fixture"})
        elif method == "config/read":
            reply({"config":{}})
        elif method == "account/rateLimits/read":
            if (Path(os.environ.get("HELDOUT_HOME", ".")) / "chat/quota").exists():
                reply({"rateLimits":{"primary":{"windowDurationMins":300,"usedPercent":20,"resetsAt":None}}})
            else:
                send({"id":rid,"error":{"code":-32600,"message":"no limits"}})
        elif method == "thread/resume" and Path("lost").exists():
            Path("lost").unlink()
            send({"id":rid,"error":{"code":-32600,"message":f"no rollout found for thread id {p['threadId']}"}})
        elif method in ("thread/start","thread/resume"):
            items = [{"id":"saved","type":"agentMessage","text":"Resumed fixture 🧭"}] if method.endswith("resume") else []
            reply({"thread":{"id":thread,"turns":[{"items":items}]},"sandbox":{"type":"workspaceWrite"}})
        elif method == "mcpServerStatus/list":
            if p.get("cursor") == "2":
                reply({"data":[{"name":"cua_repl","tools":{"js":{}}}],"nextCursor":None})
            else:
                reply({"data":[{"name":SERVER,"tools":{"task_list":{}}}],"nextCursor":"2"})
        elif method == "account/read":
            reply(dict(account=dict(type="chatgpt") if value == "revoked" else None,
                       requiresOpenaiAuth=value != "custom"))
        elif method == "turn/steer":
            if live and p["expectedTurnId"] == str(turn):
                words = read(p["input"])
                if words == "late":
                    echo(p["input"], f"steer-{rid}", p.get("clientUserMessageId"))
                    done("Read it last")
                reply({"turnId":str(turn)})
                # A busy turn acknowledges a message long before it takes it in.
                if words not in ("late", "unread"):
                    echo(p["input"], f"steer-{rid}", p.get("clientUserMessageId"))
            else:
                send({"id":rid,"error":{"code":-32600,"message":"no active turn to steer"}})
        elif method == "turn/start":
            turn += 1
            live = True
            review = None
            value = read(p["input"])
            if value=="malformed":
                os.write(1,b"{bad json\n")
                break
            initial = codex_turn("inProgress") if value in ("demo", "review", "retry") else {"id":str(turn)}
            reply({"turn":initial})
            event("turn/started",turn=initial)
            echo(p["input"], "user")
            if value == "crash":
                crash()
            if value == "diagnostic":
                # Colors can stand anywhere, and the last one is cut off.
                print("\x1b[31mModel\x1b[0m unavailable API_\x1b[2mKEY=PRI\x1b[0mVATE\x1b[3", file=sys.stderr, flush=True)
                codex_usage(0, 0)
                event("turn/completed",turn=codex_turn("failed"))
                continue
            if value in ("signed-out", "revoked", "custom"):
                # Codex 0.179.0 reports the error twice and logs each attempt in color.
                print("\x1b[31mERROR\x1b[0m failed to connect to Responses WebSocket", file=sys.stderr, flush=True)
                error = dict(message="unexpected status 401 Unauthorized",
                             codexErrorInfo=dict(httpConnectionFailed=dict(httpStatusCode=401)))
                event("error", turnId=str(turn), willRetry=False, error=error)
                event("turn/completed", turn=codex_turn("failed", error))
                continue
            if value in ("demo", "Check how slugify handles repeated spaces and run the tests."):
                codex_demo()
            elif change := switch(value):
                if change[1]:
                    codex_usage(0, 0)
                    event("turn/completed", turn=codex_turn("failed", dict(message=change[0])))
                else:
                    done(change[0])
            elif value == "show":
                for _ in range(2):
                    event("item/completed", turnId=str(turn), item=dict(id="v", type="mcpToolCall",
                          server=SERVER, tool="show", status="completed", arguments=VIEW))
                done("Shown")
            elif value == "connector":
                event("item/completed", turnId=str(turn), item=dict(id="h", type="mcpToolCall",
                      server=SERVER, tool="handoff", status="completed", arguments=PROPOSAL))
                done("Waiting for your decision.")
            elif value == "formats":
                done("""## Verified findings

- **Routing and workers** (`w80`)
  - [tools.json](file:///workspace/cli/assets/tools.json#L83-L97) → [router.rs](cli/src/router.rs)
  - [x] Verified the worker labels

---

> Review the [test guide](https://example.org/guide).

```json
{"passed":38,"cases":["tool","chat"]}
```

```diff
@@ -1 +1 @@
-old
+new
```

```math
\\frac{38}{38} = 1
```

\x1b[32mAll tests passed\x1b[0m""")
            elif value == "json":
                done('{"results":[12345678901234567890,"<b>safe</b>"]}')
            elif value.startswith("install a package"):
                done(selected(value))
            elif value.startswith("Saw "):
                done(value)
            elif value == "Use uv instead of pip.":
                done("I will use uv.")
            elif value.startswith("Handoff update from Heldout: "):
                done("Read the handoff update.")
            elif (said := lead(value)) is not None:
                done(said)
            elif value == "burst":
                waiting = set()
                for n in range(10):
                    waiting.add(f"approval-{n}")
                    send({"method":"mcpServer/elicitation/request","id":f"approval-{n}",
                        "params":{"threadId":thread,"turnId":str(turn),"serverName":"computer-use",
                        "mode":"form","message":"Capture one simulated window?",
                        "requestedSchema":{"type":"object","properties":{}}}})
            elif value in ("multiline", "blocked", "one line"):
                body = "## Checks\n\n" + "- Test the release\n" * 12 + "- Last line"
                cmd = "gh pr create --title 'Demo' --body '" + body + "'"
                if value == "blocked":
                    cmd += "\necho \u202eunsafe"
                if value == "one line":
                    cmd = TEST
                send(dict(method="item/commandExecution/requestApproval", id="script",
                          params=dict(kind="command", threadId=thread, turnId=str(turn),itemId="script",
                                      command=cmd, cwd="/demo/site", reason="Simulated request.",
                                      availableDecisions=["accept","acceptForSession","cancel"])))
            elif value == "review":
                review = test_command()
                send(dict(method="item/commandExecution/requestApproval", id=f"review-{turn}",
                          params=dict(kind="command", threadId=thread, turnId=str(turn), itemId=review["id"],
                                      startedAtMs=now_ms, environmentId=None, command=TEST, cwd=review["cwd"],
                                      reason="Run the slug tests once? This is a simulated command.")))
            elif value == "retry":
                codex_retry()
            elif value == "fail":
                event("turn/completed",turn={"id":str(turn),"status":"failed","error":{"message":"Fixture turn failed"}})
            else:
                event("item/agentMessage/delta",itemId=str(turn),delta="Checking 🧭")
                if value != "hold":
                    send({"method":"mcpServer/elicitation/request","id":"ask","params":{"threadId":thread,
                        "serverName":"computer-use","mode":"form","message":"Fixture only. Allow one simulated action?",
                        "requestedSchema":{"type":"object","properties":{}}}})
        elif rid == "script":
            done("Script decision " + request["result"]["decision"])
        elif review and rid == f"review-{turn}":
            event("serverRequest/resolved", requestId=rid)
            codex_review(review, request.get("result") == {"decision":"accept"})
            review = None
        elif str(rid).startswith("approval-"):
            assert request["result"]["action"] == "accept"
            waiting.remove(rid)
            if not waiting:
                done("All ten requests answered once.")
        elif rid == "ask":
            done("**Fixture "+request["result"]["action"]+"** 🧭")
        elif method == "turn/interrupt":
            reply({})
            if review:
                complete(review, status="declined")
                review = None
            event("turn/completed",turn={"id":str(turn),"status":"interrupted"})
    elif driver == "claude" and "--no-session-persistence" in sys.argv:
        # The person allowed one call that another client asked for.
        call = dict(type="tool_use", id="call", name="mcp__fixture__get_issue", input=PROPOSAL["arguments"])
        send(dict(type="system", subtype="init", session_id=thread, tools=[call["name"]],
                  mcp_servers=[dict(name="fixture", status="connected")]))
        send(dict(type="control_request", request_id="call", request=dict(
            subtype="can_use_tool", tool_name=call["name"], input=call["input"])))
        assert json.loads(sys.stdin.readline())["response"]["response"]["behavior"] == "allow"
        send(dict(type="assistant", message=dict(content=[call])))
        send(dict(type="user", message=dict(content=[dict(type="tool_result", tool_use_id="call", content="open")])))
        send(dict(type="result", subtype="success", is_error=False, result="Issue abc is open."))
        break
    elif driver == "claude":
        assert "--replay-user-messages" in sys.argv
        assert request["message"]["role"] == "user"
        value = read(request["message"]["content"])
        if "--resume" in sys.argv and Path("lost").exists():
            Path("lost").unlink()
            print("No conversation found with session ID:", thread, file=sys.stderr, flush=True)
            send(dict(type="result",subtype="error_during_execution",is_error=True,session_id=thread,
                      usage=dict(input_tokens=0,output_tokens=0)))
            os._exit(1)
        def replay(row):
            assert row["type"] == "user" and row["message"]["role"] == "user"
            send(dict(row, isReplay=True, parent_tool_use_id=None))
        def finish(text, **fields):
            send({"type":"assistant","message":{"id":"m","content":[{"type":"text","text":text}]}})
            send(dict(type="result",session_id=thread,subtype="success",result=text,is_error=False,**fields))
        def ask(rid, **arguments):
            send(dict(type="control_request", request_id=rid,
                      request=dict(subtype="can_use_tool", tool_name="Bash", input=arguments)))
        def answer(rid):
            reply = json.loads(sys.stdin.readline())["response"]
            assert reply["request_id"] == rid
            return reply["response"]["behavior"]
        def notification():
            send(dict(type="system",subtype="task_notification",session_id=thread,status="completed"))
            send(dict(type="system",subtype="init",session_id=thread))
        def requesting():
            send(dict(type="system",subtype="status",status="requesting",session_id=thread,
                      user_message_uuids=[request["uuid"]]))
        def local(command, result, **fields):
            # Claude answers these itself. It names the message only in the result.
            send(dict(type="result",session_id=thread,subtype="success",result=result,is_error=False,
                      num_turns=0,local_command=command,user_message_uuids=[request["uuid"]],
                      usage=dict(input_tokens=0,output_tokens=0),**fields))
        if value == "/context":
            send({"type":"system","subtype":"init","session_id":thread})
            send(dict(type="assistant",session_id=thread,message=dict(id="c",model="<synthetic>",
                      content=[dict(type="text",text="Context usage")])))
            local("context", "Context usage")
            continue
        if value == "/compact" and not Path("usage").exists():
            for status in ("compacting", None):
                send(dict(type="system",subtype="status",session_id=thread,status=status,
                          compact_result=None if status else "success"))
            send({"type":"system","subtype":"init","session_id":thread})
            send(dict(type="user",isReplay=True,uuid="other",session_id=thread,
                      message=dict(role="user",content="<local-command-stdout>Compacted</local-command-stdout>")))
            local("compact", "")
            continue
        if value == "/clear":
            send(dict(type="conversation_reset",session_id=thread,trigger="clear",
                      user_message_uuid=request["uuid"]))
            thread = "00000000-0000-4000-a000-000000000004"
            send({"type":"system","subtype":"init","session_id":thread})
            local("clear", "")
            continue
        if value.startswith("leftover"):
            # A task that died with the last process opens its own turn. Claude folds it into
            # the new message, and closes it with an empty result first.
            notification()
            send(dict(type="result",session_id=thread,subtype="success",result="",is_error=False,num_turns=0,
                      origin=dict(kind="task-notification"),usage=dict(input_tokens=0,output_tokens=0)))
            send({"type":"system","subtype":"init","session_id":thread})
            requesting()
            replay(request)
            finish("Real answer")
            continue
        if value == "overload":
            # Claude echoes the input only once the model starts to answer.
            send({"type":"system","subtype":"init","session_id":thread})
            requesting()
            for attempt in (1, 2):
                send(dict(type="system",subtype="api_retry",session_id=thread,attempt=attempt,max_retries=10,
                          retry_delay_ms=500,error_status=529,error="overloaded"))
            replay(request)
            finish("Late answer")
            continue
        if value == "replays":
            replay(request)
            extra = json.loads(sys.stdin.readline())
            # Claude replays its own notices too. They do not prove that the follow-up arrived.
            send(dict(type="user",isReplay=True,uuid="notice",origin=dict(kind="task-notification"),
                      session_id=thread,message=dict(role="user",content="<task-notification>")))
            finish("First answer")
            replay(extra)
            send({"type":"system","subtype":"init","session_id":thread})
            finish("Second answer")
            continue
        if value == "flood":
            replay(request)
            row = (json.dumps(dict(type="system",subtype="noise",session_id=thread))+"\n").encode()*500
            while True:
                os.write(1,row)
        if value == "behind":
            # The new user input is already on stdin when the background turn starts.
            notification()
            finish("Background answer")
        full = not Path("usage").exists() or int(Path("usage").read_text()) >= 967000
        if value == "/compact" and Path("nothing").exists():
            # Claude Code 2.1.354 ends a compaction with nothing to do without any status.
            told()
            send(dict(type="system",subtype="init",session_id=thread,user_message_uuids=[request["uuid"]]))
            send(dict(type="assistant",session_id=thread,message=dict(id="c",model="<synthetic>",role="assistant",
                      content=[dict(type="text",text="Error: No messages to compact")])))
            replay(dict(request,message=dict(role="user",content="<command-name>/compact</command-name>")))
            local("compact", "Error: No messages to compact")
            continue
        if value.startswith("packed") and full or value == "/compact" and Path("usage").exists():
            # Claude Code 2.1.354 names the message, then compacts for a minute or more. An interrupt
            # discards the summary. Messages that arrive meanwhile join the turn, unless withdrawn.
            manual = value.startswith("/")
            named = [request["uuid"]]
            def status(**fields):
                send(dict(type="system",subtype="status",session_id=thread,**fields))
            if not manual:
                send(dict(type="system",subtype="init",session_id=thread,user_message_uuids=named))
                requesting()
            Path("pid").write_text(str(os.getpid()))
            with open("compactions","a") as log:
                log.write("started\n")
            status(status="compacting")
            waited, stopped, word, until = [], False, "", time.time() + 0.4
            def compacting():
                """Whether a line comes before the end. It ends on a word, "message" with the next message."""
                global word
                if gate is None:
                    return time.time() < until and sys.stdin.waiting(until-time.time())
                while not sys.stdin.waiting(0):
                    if word and (word != "message" or waited):
                        return False
                    if gate in select.select([0, gate], [], [])[0]:
                        word = told()
                return True
            while compacting():
                row = json.loads(sys.stdin.readline())
                ask = row.get("request",{})
                if row["type"] == "user":
                    waited.append(row)
                elif ask.get("subtype") == "cancel_async_message":
                    gone = [m for m in waited if m["uuid"] == ask["message_uuid"]]
                    waited = [m for m in waited if m not in gone]
                    send(dict(type="control_response",response=dict(request_id=row["request_id"],
                              subtype="success",response=dict(cancelled=bool(gone),message_uuid=ask["message_uuid"]))))
                elif ask.get("subtype") == "interrupt":
                    send(dict(type="control_response",response=dict(request_id=row["request_id"],
                              subtype="success",response=dict(still_queued=[]))))
                    stopped = True
                    break
            if word == "crash":
                # Claude repeats this status while it compacts.
                status(status="compacting")
                os._exit(17)
            def interrupted():
                send(dict(type="user",session_id=thread,message=dict(role="user",content=[
                    dict(type="text",text="[Request interrupted by user]")])))
                send(dict(type="result",session_id=thread,subtype="error_during_execution",is_error=True,
                          num_turns=2,user_message_uuids=named,usage=dict(input_tokens=0,output_tokens=0)))
            if stopped:
                status(status=None,compact_result="failed")
                if not manual:
                    replay(request)
                interrupted()
                continue
            Path("usage").write_text("2600")
            with open("compactions","a") as log:
                log.write("finished\n")
            status(status=None,compact_result="success")
            summary = dict(type="user",session_id=thread,message=dict(role="user",
                           content="This session is being continued from a previous conversation."))
            if manual:
                send(dict(type="system",subtype="init",session_id=thread,user_message_uuids=named))
                send(dict(type="system",subtype="compact_boundary",session_id=thread))
                send(summary)
                send(dict(type="user",isReplay=True,uuid="other",session_id=thread,
                          message=dict(role="user",content="<local-command-stdout>Compacted </local-command-stdout>")))
                replay(dict(request,message=dict(role="user",content="<command-name>/compact</command-name>")))
                local("compact", "")
                if not waited:
                    continue
                # What waited behind the command opens its own turn.
                heads = [waited.pop(0)]
                named = [heads[0]["uuid"]]
                send(dict(type="system",subtype="init",session_id=thread,user_message_uuids=named))
                status(status="requesting",user_message_uuids=named)
                replay(heads[0])
            else:
                heads = [request]
                replay(request)
                send(dict(type="system",subtype="compact_boundary",session_id=thread))
                send(summary)
            for row in waited:
                replay(row)
                named.append(row["uuid"])
                status(status="requesting",user_message_uuids=named)
            # An interrupt can land between the summary and the answer.
            if word == "interrupt" or gate is None and sys.stdin.waiting(0.05):
                row = json.loads(sys.stdin.readline())
                assert row["request"]["subtype"] == "interrupt"
                send(dict(type="control_response",response=dict(request_id=row["request_id"],
                          subtype="success",response=dict(still_queued=[]))))
                interrupted()
                continue
            text = "Answered " + " + ".join(m["message"]["content"] for m in heads + waited)
            send({"type":"assistant","message":{"id":"m","content":[{"type":"text","text":text}]}})
            send(dict(type="result",session_id=thread,subtype="success",result=text,is_error=False,
                      num_turns=1,user_message_uuids=named,usage=dict(input_tokens=10,output_tokens=5)))
            continue
        if value.startswith("fill"):
            # The reply that takes the chat over the limit where the next message compacts.
            Path("usage").write_text("990000")
            if value == "fill nothing":
                Path("nothing").touch()
        if value.startswith("compact"):
            # Claude compacts a long chat before it echoes the input.
            send({"type":"system","subtype":"init","session_id":thread})
            def status(**fields):
                send(dict(type="system",subtype="status",session_id=thread,**fields))
            status(status="requesting")
            status(status="compacting")
            if value == "compact-stop":
                time.sleep(60)
                break
            status(status="compacting")
            status(status=None,compact_result="success")
        replay(request)
        if value in ("closed-input", "stopped-reading"):
            if value == "closed-input":
                os.close(0)
            send({"type":"system","subtype":"init","session_id":thread})
            time.sleep(60)
            break
        reached = {"mcp_servers":[{"name":SERVER,"status":"connected"}]} if value == "approve" else {}
        send({"type":"system","subtype":"init","session_id":thread,**reached})
        if change := switch(value):
            if not change[1]:
                finish(change[0])
                continue
            send(dict(type="result",session_id=thread,subtype="success",result=change[0],is_error=True,
                      usage=dict(input_tokens=0,output_tokens=0)))
            break
        if JOB in value:
            heldout = Heldout()
            Path("greeting.txt").write_text("Good morning\n")
            heldout("tell_parent", kind="question", text="Which name goes into the greeting?")
            finish("I wait for the name.")
            continue
        if "The name is Ada." in value:
            heldout = heldout or Heldout()
            Path("greeting.txt").write_text("Good morning, Ada\n")
            heldout("task_done", summary="The greeting names Ada.")
            finish("Done.")
            continue
        if value == "behind":
            finish("User answer")
            continue
        if value == "compact":
            finish(value)
            continue
        if value == "notify":
            finish("Scheduled")
            notification()
            name = "mcp__heldout__roles_list"
            send(dict(type="control_request",request_id="roles",request=dict(
                subtype="can_use_tool",tool_name=name,input={})))
            assert answer("roles") == "allow"
            send(dict(type="assistant",message=dict(id="task",content=[
                dict(type="tool_use",id="roles",name=name,input={})])))
            send(dict(type="user",message=dict(content=[
                dict(type="tool_result",tool_use_id="roles",content="[]")])))
            ask("check", command=TEST)
            assert answer("check") == "deny"
            extra = json.loads(sys.stdin.readline())
            assert read(extra["message"]["content"]) == "more"
            replay(extra)
            finish("Background answer")
            continue
        if value == "background":
            tool = hold()
            finish(f"{os.getpid()} {tool.pid}")
            continue
        if value.startswith('<heldout source="workers">'):
            assert tool is None or tool.poll() is None
            finish(f"{os.getpid()} {tool and tool.pid}")
            continue
        if value == "leave":
            finish(str(os.getpid()))
            break
        if value == "resumed":
            assert sys.argv[sys.argv.index("--resume")+1] == thread
            finish(str(os.getpid()))
            continue
        if value == "crash":
            crash(dict(type="result",subtype="error",is_error=True,session_id=thread,
                       usage=dict(input_tokens=0,output_tokens=0)))
        if value == "worker-tools":
            for tool, args in [
                ("worker_send", dict(worker="w2", message="Keep it.", re=9)),
                ("worker_start", dict(title="Check", task="Read", prompt="Test")),
            ]:
                send(dict(type="control_request", request_id=tool, request=dict(
                    subtype="can_use_tool", tool_name=f"mcp__heldout__{tool}", input=args)))
                reply = json.loads(sys.stdin.readline())["response"]
                assert reply["request_id"] == tool
                assert reply["response"] == dict(behavior="allow", updatedInput=args)
            finish("Sent")
            break
        if value in ("signed-out", "expired"):
            text = "Not logged in · Please run /login" if value == "signed-out" else "Login expired · Please run /login"
            send(dict(type="assistant", error="authentication_failed", isApiErrorMessage=True,
                      message=dict(model="<synthetic>", content=[dict(type="text", text=text)])))
            send(dict(type="result", subtype="success", is_error=True, session_id=thread, result=text,
                      usage=dict(input_tokens=0, output_tokens=0)))
            continue
        if value == "api-failure":
            send(dict(type="assistant", error="invalid_request", isApiErrorMessage=True,
                      message=dict(content=[dict(type="text", text="Model retired. API_KEY=PRIVATE")])))
            send(dict(type="result", subtype="error", is_error=True, session_id=thread,
                      usage=dict(input_tokens=0, output_tokens=0)))
            break
        if value in ("steer", "late-steer", "queued-interrupt"):
            if value == "late-steer":
                send(dict(type="assistant",message=dict(id="m",content=[dict(type="text",text="First answer")])))
            extra = json.loads(sys.stdin.readline())
            # Heldout can add a note about questions below it.
            assert read(extra["message"]["content"]).split("\n")[0] == "more"
            # Neither a tool result nor an agent's user row is a receipt.
            send(dict(type="user",message=dict(content=[dict(type="tool_result",tool_use_id="t")])))
            send(dict(type="user",agent_id="a",message=dict(content="more")))
            if value == "late-steer":
                send(dict(type="user",message=dict(content="This session is being continued after compaction.")))
                send(dict(type="user",message=dict(content="<local-command-stdout>done</local-command-stdout>")))
                send(dict(type="result",session_id=thread,subtype="success",result="First answer",
                          usage=dict(input_tokens=4,output_tokens=2)))
                replay(extra)
                send({"type":"system","subtype":"init","session_id":thread})
                finish("Second answer")
                continue
            if value == "steer":
                replay(extra)
                send({"type":"assistant","message":{"id":"m","content":[{"type":"text","text":"Steered"}]}})
        if value in ("steer", "interrupt-closed", "late-interrupt", "queued-interrupt", "reject-interrupt"):
            stop = json.loads(sys.stdin.readline())
            assert stop["type"] == "control_request" and stop["request"]["subtype"] == "interrupt"
            if value == "reject-interrupt":
                send({"type":"control_response","response":{"request_id":stop["request_id"],"subtype":"error"}})
                finish(str(os.getpid()))
                continue
            if value == "interrupt-closed":
                Path("interrupted").touch()
                break
            send({"type":"control_response","response":{"request_id":stop["request_id"],"subtype":"success"}})
            if value == "queued-interrupt":
                send(dict(type="user",parent_tool_use_id=None,message=dict(role="user",content=[
                    dict(type="text",text="[Request interrupted by user]")])))
            if value == "late-interrupt":
                send(dict(type="assistant", message=dict(content=[dict(type="text",text="Already done")])))
                send(dict(type="result", session_id=thread, subtype="success", result="Already done",
                          usage=dict(input_tokens=11, output_tokens=2)))
            else:
                send(dict(type="result",session_id=thread,subtype="error",is_error=True))
            if value == "queued-interrupt":
                replay(extra)
                send({"type":"system","subtype":"init","session_id":thread})
                told()
                finish("Queued answer")
            replacement = json.loads(sys.stdin.readline())
            assert replacement["type"] == "user" and read(replacement["message"]["content"]) == "instead"
            replay(replacement)
            finish("Replaced in place")
            break
        if value == "instead":
            assert Path("interrupted").exists() and sys.argv[sys.argv.index("--resume")+1] == thread
            finish("Resumed")
            break
        if value == "questions":
            first = dict(question="Which branch?", header="Branch", multiSelect=False,
                         options=[dict(label="Main",description="Stable",preview="git switch main"),dict(label="Next")])
            second = dict(question="What to run?", multiSelect=True, options=[dict(label="Tests"),dict(label="Lint")])
            def question(rid, rows):
                data = dict(questions=rows,metadata=dict(source="PRIVATE"))
                send(dict(type="control_request",request_id=rid,request=dict(
                    subtype="can_use_tool",tool_name="AskUserQuestion",input=data)))
                return data
            question("withdrawn", [first])
            send(dict(type="control_cancel_request",request_id="withdrawn"))
            data = question("answer", [first, second])
            response = json.loads(sys.stdin.readline())["response"]
            assert response["request_id"] == "answer" and response["subtype"] == "success"
            data["answers"] = {"Which branch?":"release","What to run?":"Tests, Lint"}
            assert response["response"] == dict(behavior="allow",updatedInput=data)
            data = question("partial", [first, second])
            response = json.loads(sys.stdin.readline())["response"]
            data["answers"] = {"What to run?":"Lint"}
            assert response["request_id"] == "partial"
            assert response["response"] == dict(behavior="allow",updatedInput=data)
            question("skip", [first])
            assert answer("skip") == "deny"
            question("repeated", [first, first])
            response = json.loads(sys.stdin.readline())["response"]
            assert response["request_id"] == "repeated" and "as text" in response["response"]["message"]
            finish("Answered")
            break
        if value == "show":
            send(dict(type="control_request", request_id="show", request=dict(
                subtype="can_use_tool", tool_name=SHOW, input=VIEW)))
            assert answer("show") == "allow"
            for _ in range(2):
                send(dict(type="assistant", message=dict(id="v", content=[
                    dict(type="tool_use", id="1", name=SHOW, input=VIEW)])))
            finish("Shown")
            break
        if value == "connector":
            send(dict(type="control_request", request_id="handoff", request=dict(
                subtype="can_use_tool", tool_name=HANDOFF, input=PROPOSAL)))
            assert answer("handoff") == "allow"
            send({"type":"assistant","message":{"id":"h","content":[dict(type="tool_use",id="1",
                 name=HANDOFF,input=PROPOSAL)]}})
            finish("Waiting for your decision.")
            break
        if value == "demo":
            claude_demo()
            continue
        if value == "long":
            # A lead that thinks, says what it does, starts a worker, then waits inside the turn.
            def stream(**event):
                send({"type":"stream_event","event":event,"session_id":thread,"parent_tool_use_id":None})
            stream(type="message_start",message={"id":"m1","model":"claude-opus-5-5"})
            stream(type="content_block_start",index=0,content_block={"type":"thinking","thinking":""})
            stream(type="content_block_delta",index=0,delta={"type":"thinking_delta","thinking":"PRIVATE"})
            stream(type="content_block_stop",index=0)
            stream(type="content_block_start",index=1,content_block={"type":"text","text":""})
            stream(type="content_block_delta",index=1,delta={"type":"text_delta","text":"Starting a worker."})
            stream(type="content_block_stop",index=1)
            start = {"type":"tool_use","id":"t1","name":f"mcp__{SERVER}__worker_start","input":{}}
            stream(type="content_block_start",index=2,content_block=start)
            send({"type":"assistant","message":{"id":"m1","content":[{**start,"input":{"title":"Check links"}}]},
                  "session_id":thread,"parent_tool_use_id":None})
            stream(type="content_block_stop",index=2)
            stream(type="message_stop")
            send({"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t1",
                  "content":[{"type":"text","text":json.dumps({"worker":"w1","status":"working"})}]}]},
                  "session_id":thread,"parent_tool_use_id":None})
            told()
            stream(type="message_start",message={"id":"m2","model":"claude-opus-5-5"})
            stream(type="content_block_delta",index=0,delta={"type":"text_delta","text":"The worker finished."})
            send({"type":"assistant","message":{"id":"m2","content":[{"type":"text","text":"The worker finished."}]},
                  "session_id":thread,"parent_tool_use_id":None})
            send({"type":"result","session_id":thread,"subtype":"success","result":"The worker finished.","is_error":False})
            break
        if value.startswith("install a package"):
            finish(selected(value))
            break
        if value.startswith("Saw "):
            finish(value)
            break
        if value == "approve":
            # Neither a hidden argument nor a reused request ID can be approved.
            ask("hidden", command=TEST, extra="PRIVATE")
            assert answer("hidden") == "deny"
            ask("twice", command=TEST)
            ask("twice", command="rm -r build")
            assert answer("twice") == "deny"
            ask("once", command=TEST, description="PRIVATE")
            finish("Fixture " + answer("once"), usage=dict(input_tokens=7, output_tokens=3))
            break
        send({"type":"stream_event","event":{"type":"message_start","message":{"id":"m"}}})
        if value == "hold":
            tool = hold()
            send({"type":"stream_event","event":{"type":"content_block_delta","index":0,
                "delta":{"type":"text_delta","text":str(tool.pid)}}})
            tool.wait()
            break
        for part in ("Claude ","**fixture**"," 🧭"):
            send({"type":"stream_event","event":{"type":"content_block_delta","index":0,
                "delta":{"type":"text_delta","text":part}}})
            pause(80)
        finish("Claude **fixture** 🧭")
        continue
    else:
        assert request["event"] == "user" and request["message"]["content"]
        if request["message"]["content"] == "refused":
            send({"event":"error","error":{"message":"No session"}})
            break
        if request["message"]["content"] in ("signed-out", "no-answer"):
            # Antigravity 1.6.1 gives the reason only in its error output. A server can say the same.
            who = "Error" if request["message"]["content"] == "signed-out" else "github"
            print(f"{who}: authentication required. Run 'antigravity' to log in, then retry.", file=sys.stderr, flush=True)
            send({"event":"result","result":{"conversation_id":"","status":"ERROR","response":"",
                  "error":"authentication failed or timed out"}})
            sys.exit(1)
        if request["message"]["content"] == "instead":
            assert sys.argv[sys.argv.index("--conversation")+1] == thread
        if "--conversation" in sys.argv and Path("lost").exists():
            # Antigravity 1.6.1 says so only in its error output.
            Path("lost").unlink()
            print(f'error: conversation "{thread}" not found', file=sys.stderr, flush=True)
            sys.exit(1)
        send({"event":"init","conversation_id":thread})
        if request["message"]["content"] == "crash":
            crash()
        if change := switch(request["message"]["content"]):
            if not change[1]:
                send({"event":"step_update","step_update":{"step_index":1,"step_type":"agent_response",
                      "conversation_id":thread,"text_delta":change[0],"state":"DONE"}})
            send({"event":"result","result":{"status":"ERROR" if change[1] else "SUCCESS","conversation_id":thread,
                  "response":"" if change[1] else change[0],"error":change[0] if change[1] else None}})
            break
        if request["message"]["content"] in ("show", "connector"):
            # What agy 1.6.1 sent for a call of show, one of handoff and a subagent that calls show.
            # Only ids, paths and the resource are changed.
            _, *steps, result = RECORDED.read_text().splitlines()
            for line in steps * (2 if request["message"]["content"] == "show" else 1) + [result]:
                print(line, flush=True)
            break
        if request["message"]["content"] == "demo":
            agy_demo()
            break
        if request["message"]["content"].startswith("install a package"):
            answer = selected(request["message"]["content"])
            send({"event":"step_update","step_update":{"step_index":1,"step_type":"agent_response",
                  "conversation_id":thread,"text_delta":answer,"state":"DONE"}})
            send({"event":"result","result":{"status":"SUCCESS","conversation_id":thread,"response":answer}})
            break
        if request["message"]["content"] == "hold":
            tool = hold()
            send({"event":"step_update","step_update":{"step_index":1,"step_type":"agent_response",
                "conversation_id":thread,"text_delta":str(tool.pid),"state":"ACTIVE"}})
            tool.wait()
            break
        for state,part in (("ACTIVE","Antigravity "),("ACTIVE","**fixture**"),("DONE"," 🧭")):
            send({"event":"step_update","step_update":{"step_index":1,"step_type":"agent_response",
                "conversation_id":thread,"text_delta":part,"state":state}})
            pause(80)
        send({"event":"result","result":{"status":"SUCCESS","conversation_id":thread,"response":"Antigravity **fixture** 🧭"}})
        break
