#!/usr/bin/python3
"""Deterministic, offline stdio stand-in for the three chat transports."""
import json
import os
import subprocess
import sys
import time
from pathlib import Path

driver = Path(sys.argv[0]).name
if sys.argv[1:] == ["--version"]:
    print("2.1.354 (Claude Code)" if driver == "claude" else "2.1.354")
    sys.exit(0)
thread = {"codex": "00000000-0000-4000-a000-000000000001", "claude": "00000000-0000-4000-a000-000000000002",
          "agy": "00000000-0000-4000-a000-000000000003"}[driver]
turn = 0
live = False
review = None
total_usage = {}

def send(data):
    # Always split a multibyte character across writes when present.
    buf = (json.dumps(data, ensure_ascii=False) + "\n").encode()
    middle = max(1, buf.find("🌿".encode()) + 1)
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

SERVER = "fern"
HANDOFF = f"mcp__{SERVER}__handoff"
SHOW = f"mcp__{SERVER}__show"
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

def crash():
    print("old detail", "x" * 100000, file=sys.stderr)
    print("Sign-in failed API_KEY=PRIVATE", file=sys.stderr)
    sys.exit(17)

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
ANSWER = f"""### Slug tests passed 🌿

**All 3 cases passed.** In `src/slug.py`, `split()` trims the ends and groups consecutive spaces.

```python
{CODE}
```

| Title | Slug |
| --- | --- |
| `Red Fern` | `red-fern` |
| `  Red   Fern  ` | `red-fern` |
| Only spaces | `""` |

No files changed."""

now_ms = 1800000000000

def pause(ms):
    global now_ms
    time.sleep(ms / 1000)
    now_ms += ms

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
        elif method in ("thread/start","thread/resume"):
            items = [{"id":"saved","type":"agentMessage","text":"Resumed fixture 🌿"}] if method.endswith("resume") else []
            reply({"thread":{"id":thread,"turns":[{"items":items}]},"sandbox":{"type":"workspaceWrite"}})
        elif method == "mcpServerStatus/list":
            if p.get("cursor") == "2":
                reply({"data":[{"name":"cua_repl","tools":{"js":{}}}],"nextCursor":None})
            else:
                reply({"data":[{"name":SERVER,"tools":{"task_list":{}}}],"nextCursor":"2"})
        elif method == "turn/steer":
            if live and p["expectedTurnId"] == str(turn):
                reply({"turnId":str(turn)})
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
                print("Model unavailable API_KEY=PRIVATE", file=sys.stderr, flush=True)
                codex_usage(0, 0)
                event("turn/completed",turn=codex_turn("failed"))
                continue
            if value in ("demo", "Check how slugify handles repeated spaces and run the tests."):
                codex_demo()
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
            elif value == "burst":
                waiting = set()
                for n in range(10):
                    waiting.add(f"approval-{n}")
                    send({"method":"mcpServer/elicitation/request","id":f"approval-{n}",
                        "params":{"threadId":thread,"turnId":str(turn),"serverName":"computer-use",
                        "mode":"form","message":"Capture one simulated window?",
                        "requestedSchema":{"type":"object","properties":{}}}})
            elif value in ("multiline", "blocked"):
                body = "## Checks\n\n" + "- Test the release\n" * 12 + "- Last line"
                cmd = "gh pr create --title 'Demo' --body '" + body + "'"
                if value == "blocked":
                    cmd += "\necho \u202eunsafe"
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
                event("item/agentMessage/delta",itemId=str(turn),delta="Checking 🌿")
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
            done("**Fixture "+request["result"]["action"]+"** 🌿")
        elif method == "turn/interrupt":
            reply({})
            if review:
                complete(review, status="declined")
                review = None
            event("turn/completed",turn={"id":str(turn),"status":"interrupted"})
    elif driver == "claude":
        assert "--replay-user-messages" in sys.argv
        assert request["message"]["role"] == "user"
        value = read(request["message"]["content"])
        def replay(row):
            assert row["type"] == "user" and row["message"]["role"] == "user"
            send(dict(row, isReplay=True, parent_tool_use_id=None))
        def finish(text):
            send({"type":"assistant","message":{"id":"m","content":[{"type":"text","text":text}]}})
            send({"type":"result","session_id":thread,"subtype":"success","result":text,"is_error":False})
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
        if value == "behind":
            # The new user input is already on stdin when the background turn starts.
            notification()
            finish("Background answer")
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
        if value == "closed-input":
            os.close(0)
            send({"type":"system","subtype":"init","session_id":thread})
            time.sleep(60)
            break
        send({"type":"system","subtype":"init","session_id":thread})
        if value == "behind":
            finish("User answer")
            continue
        if value == "compact":
            finish(value)
            continue
        if value == "notify":
            finish("Scheduled")
            notification()
            name = "mcp__fern__roles_list"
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
        if value.startswith('<fern source="workers">'):
            assert tool.poll() is None
            finish(f"{os.getpid()} {tool.pid}")
            continue
        if value == "leave":
            finish(str(os.getpid()))
            break
        if value == "resumed":
            assert sys.argv[sys.argv.index("--resume")+1] == thread
            finish(str(os.getpid()))
            continue
        if value == "crash":
            send(dict(type="result",subtype="error",is_error=True,session_id=thread,
                      usage=dict(input_tokens=0,output_tokens=0)))
            crash()
        if value == "worker-tools":
            for tool, args in [
                ("worker_send", dict(worker="w2", message="Keep it.", re=9)),
                ("worker_start", dict(title="Check", task="Read", prompt="Test")),
            ]:
                send(dict(type="control_request", request_id=tool, request=dict(
                    subtype="can_use_tool", tool_name=f"mcp__fern__{tool}", input=args)))
                reply = json.loads(sys.stdin.readline())["response"]
                assert reply["request_id"] == tool
                assert reply["response"] == dict(behavior="allow", updatedInput=args)
            finish("Sent")
            break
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
            assert read(extra["message"]["content"]) == "more"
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
                time.sleep(11)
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
            time.sleep(1.2)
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
            finish("Fixture " + answer("once"))
            break
        send({"type":"stream_event","event":{"type":"message_start","message":{"id":"m"}}})
        if value == "hold":
            tool = hold()
            send({"type":"stream_event","event":{"type":"content_block_delta","index":0,
                "delta":{"type":"text_delta","text":str(tool.pid)}}})
            tool.wait()
            break
        for part in ("Claude ","**fixture**"," 🌿"):
            send({"type":"stream_event","event":{"type":"content_block_delta","index":0,
                "delta":{"type":"text_delta","text":part}}})
            time.sleep(.08)
        finish("Claude **fixture** 🌿")
        continue
    else:
        assert request["event"] == "user" and request["message"]["content"]
        if request["message"]["content"] == "refused":
            send({"event":"error","error":{"message":"No session"}})
            break
        if request["message"]["content"] == "instead":
            assert sys.argv[sys.argv.index("--conversation")+1] == thread
        send({"event":"init","conversation_id":thread})
        if request["message"]["content"] == "crash":
            crash()
        if request["message"]["content"] == "show":
            for _ in range(2):
                send(dict(event="step_update", step_update=dict(step_index=1, step_type="tool",
                     conversation_id=thread, state="DONE", tool_info=dict(name=SHOW, parameters=json.dumps(VIEW)))))
            send(dict(event="result", result=dict(status="SUCCESS", conversation_id=thread, response="Shown")))
            break
        if request["message"]["content"] == "connector":
            send({"event":"step_update","step_update":{"step_index":1,"step_type":"tool",
                  "conversation_id":thread,"state":"DONE","tool_info":{"name":HANDOFF,"parameters":PROPOSAL}}})
            send({"event":"result","result":{"status":"SUCCESS","conversation_id":thread,"response":"Waiting for your decision."}})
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
        for state,part in (("ACTIVE","Antigravity "),("ACTIVE","**fixture**"),("DONE"," 🌿")):
            send({"event":"step_update","step_update":{"step_index":1,"step_type":"agent_response",
                "conversation_id":thread,"text_delta":part,"state":state}})
            time.sleep(.08)
        send({"event":"result","result":{"status":"SUCCESS","conversation_id":thread,"response":"Antigravity **fixture** 🌿"}})
        break
