import { expect, test } from "vitest"
import type { CallStatus, Item } from "../src/bridge/data"
import { callDetails, callPreview, duration, operation, summarize, updateCall, usageText, type Call } from "../src/lib/activity"
import { commandOutcome, grow, linked } from "../src/lib/command"
import { editPaths, parseDiff } from "../src/lib/diff"
import { cleanTerminal, prettyJSON } from "../src/lib/text"

const update = (call: Call, item: Partial<Item>) => updateCall(call, { id: "1", ...item })
const details = (call: Call, elapsed = "") =>
  callDetails(call, operation(call), elapsed).flatMap((detail) => [detail.label, "sources" in detail ? detail.sources : detail.value])

test.each<[Partial<Item>, string, string, string]>([
  [{ kind: "mcpToolCall", text: "workspace · read_file" }, "Read file", "workspace", "read"],
  [{ kind: "mcpToolCall", text: "heldout · worker_start" }, "Heldout", "worker start", "heldout"],
  [{ kind: "mcpToolCall", text: "heldout · worker_start", target: "CLI picker", worker: "w3" }, "Heldout", "worker start · CLI picker · w3", "heldout"],
  [{ kind: "dynamicToolCall", text: "Tool · check_links" }, "check links", "", "tool"],
  [{ kind: "collabAgentToolCall", text: "Agent · spawnAgent" }, "Agent", "spawnAgent", "collabAgentToolCall"],
  [{ text: "mcp__heldout__task_list" }, "Heldout", "task list", "heldout"],
  [{ text: "mcp__workspace__read_file" }, "Read file", "workspace", "read"],
  [{ text: "Read", target: "a.rs", model: "Opus 5.5" }, "Read file", "a.rs", "read"],
  [{ text: "view_file" }, "Read file", "", "read"],
  [{ text: "Bash" }, "Run command", "", "commandExecution"],
  [{ text: "run_command" }, "Run command", "", "commandExecution"],
  [{ text: "tasks · 2 subagents" }, "Tasks", "2 subagents", "tasks"],
  [{ text: "tasks · 2 subagents", worker: "Researcher, Coder" }, "Tasks", "2 subagents · Researcher, Coder", "tasks"],
  [{ text: "mcp__playwright__browser_click", target: "Submit" }, "Browser", "click · Submit", "browser"],
  [{ text: "mcp__Claude_in_Chrome__navigate", target: "https://example.org" }, "Browser", "navigate · https://example.org", "browser"],
  [{ kind: "mcpToolCall", text: "cua_repl · js" }, "Computer", "js", "computer"],
  [{ text: "mcp__computer-use__left_click", target: "Preview" }, "Computer", "left click · Preview", "computer"],
  [{ text: "mcp__nodes__evacuate", target: "n1" }, "evacuate", "n1", "tool"],
  [{ text: "Agent", target: "Audit login", worker: "Explore", model: "Sonnet 5.5" }, "Agent", "Audit login · Explore · Sonnet 5.5", "collabAgentToolCall"],
  [{ kind: "webSearch", action: "openPage", text: "Web search", target: "https://example.org" }, "Open page", "https://example.org", "openPage"],
  [{ kind: "webSearch", action: "constructor", text: "Web search", target: "q" }, "Search web", "q", "webSearch"],
  [{ kind: "fileChange", text: "Edited x.rs" }, "Edit files", "x.rs", "fileChange"],
  [{ text: "constructor" }, "constructor", "", "tool"],
])("A call says what it does: %o", (item, label, detail, icon) => {
  const act = operation({ id: "1", ...item })
  expect([act.label, act.detail, act.icon]).toEqual([label, detail, icon])
})

test("Times and tokens show only what was reported", () => {
  expect([92, 60000, 3603000].map(duration)).toEqual(["0s", "1m 0s", "1h 0m 3s"])
  expect(usageText({ input: -1, output: NaN })).toBe("")
  expect(usageText({ output: 7 })).toBe("↓ 7")
})

test("Late details land in reading order, and a sparse update keeps the rest", () => {
  let call = update({ id: "1" }, { text: "Grep", model: "Opus 5.5" })
  expect(details(call)).toEqual(["Model", "Opus 5.5", "Tool", "Grep"])
  call = update(call, { target: "fn main", args: [["Pattern", "fn main"], ["Path", "src"]] })
  call = update(call, { error: "Timed out", report: "3 files" })
  expect(details(call)).toEqual(["Pattern", "fn main", "Path", "src", "Result", "3 files", "Model", "Opus 5.5", "Error", "Timed out", "Tool", "Grep"])
  expect(details(update(call, { args: [["Pattern", "fn main"]] }))).not.toContain("Path")
  const command = "printf '<b>  " + "x".repeat(96) + "</b>'\nnext"
  call = update(update({ id: "1" }, { kind: "commandExecution", text: command, target: "src" }), { text: "", target: undefined, exitCode: 0, durationMs: 1400 })
  expect(details(call)).toEqual(["Command", command, "Target", "src", "Tool", "commandExecution", "Duration", "1.4s", "Exit code", "0"])
  expect(callPreview(call, operation(call)).length).toBeLessThan(90)
})

test("A web search names its first query and lists the rest", () => {
  const queries = "rust async traits\nrust dyn async\nasync fn in trait"
  const call = update({ id: "1" }, {
    kind: "webSearch", text: "Web search", target: "rust async traits", more: 2, report: "12 results", durationMs: 2400,
    args: [["Queries", queries], ["Allowed domains", "docs.rs, rust-lang.org"]],
    sources: [{ title: "Async <b>book</b>", url: "https://rust-lang.github.io/async-book/" }, { title: "Offline notes", url: null }],
  })
  expect(callPreview(call, operation(call))).toBe("rust async traits +2")
  expect(details(call)).toEqual(["Queries", queries, "Allowed domains", "docs.rs, rust-lang.org", "Result", "12 results", "Sources",
    [{ title: "Async <b>book</b>", url: "https://rust-lang.github.io/async-book/" }, { title: "Offline notes", url: "" }], "Tool", "webSearch", "Duration", "2.4s"])
  expect(summarize([{ call, status: "completed" }], 1, 0).caption).toBe("Searched the web for “rust async traits” +2")
})

test("Malformed details and unsafe links never get through", () => {
  const call = update({ id: "1" }, {
    text: "WebFetch", target: "docs", more: -1, report: { text: "private" }, error: ["private"], worker: 7, model: null,
    args: [["Prompt", { text: "private" }], ["private"], "private", ["Prompt", "Summarize"], ["", "private"]],
    sources: [null, "private", { url: "javascript:private" }, { url: "https://user:private@example.org" }, { url: "file:///private" },
      { title: "Titled", url: "https://user:private@example.org" }, { title: 7, url: "https://example.org/a" }],
  } as unknown as Partial<Item>)
  expect(details(call)).toEqual(["Target", "docs", "Prompt", "Summarize", "Sources",
    [{ title: "Titled", url: "" }, { title: "", url: "https://example.org/a" }], "Tool", "WebFetch"])
  const odd = update({ id: "1" }, { text: "Read", args: "private", sources: { url: "https://example.org/private" }, target: { path: "private" }, exitCode: "private", durationMs: -1 } as unknown as Partial<Item>)
  expect(details(odd)).toEqual(["Tool", "Read"])
})

test("A long group of calls keeps a short summary", () => {
  const calls = Array.from({ length: 3 }, (_, i): { call: Call; status: CallStatus } => ({ call: { id: "" + i, text: "Tool " + i }, status: "completed" }))
  const { title } = summarize(calls, 1000, 1)
  expect(title).toMatch(/\+997.*Check results/)
  expect(title.length).toBeLessThan(90)
})

test("Only valid JSON objects and arrays are formatted, and their tokens stay as they are", () => {
  expect(prettyJSON('{"id":12345678901234567890,"id":1.0,"a":[],"b":"\\u00e9"}')).toBe('{\n  "id": 12345678901234567890,\n  "id": 1.0,\n  "a": [],\n  "b": "\\u00e9"\n}')
  for (const invalid of ["ordinary text", "true", "{} trailing", "{", "[1,]", "[1]\n[2]", "[".repeat(64) + "]".repeat(64)]) expect(prettyJSON(invalid)).toBeUndefined()
})

test.each([
  ["\x1b[32mOK\x1b[0m 🧭 \x1b]8;;https://example.org\x07path\x1b]8;;\x1b\\", "OK 🧭 path"],
  ["OK\x1b[32", "OK"], ["OK\x1b]8;;partial", "OK"], ["x[42]", "x[42]"],
])("Terminal escapes disappear without changing the text: %j", (text, seen) => expect(cleanTerminal(text)).toBe(seen))

test("The names of edited files come from the target and the lists of a call", () => {
  expect(editPaths({ icon: "read", target: "a.rs" })).toEqual([])
  expect(editPaths({ icon: "edit", target: "./a.rs" })).toEqual(["a.rs"])
  expect(editPaths({ icon: "fileChange" }, [["Added", "a.rs\nb.rs"], ["Moved", "c.rs → d.rs"], ["Result", "e.rs"]])).toEqual(["a.rs", "b.rs", "c.rs", "d.rs"])
})

test("Blank context without its leading space keeps both line numbers of Git", () => {
  const [hunk] = parseDiff("@@ -1,3 +1,3 @@\n a\n\n-old\n+new\n")
  expect(hunk!.rows.slice(-2).map((row) => row.before || row.after)).toEqual([3, 3])
})

const row = { type: "command", id: "k", command: "x", output: "", status: "ended" } as const
test.each([
  [{ status: "running" }, "Running", "inProgress"], [{ code: 0 }, "Succeeded", "completed"], [{ code: 1 }, "Exit code 1", "failed"],
  [{ code: null }, "Ended", "failed"], [{ status: "stopped" }, "Stopped", "interrupted"], [{ status: "failed" }, "Failed", "failed"],
])("A command says how it ended: %o", (end, outcome, status) => expect(commandOutcome({ ...row, ...end })).toMatchObject({ outcome, status }))

test("The output of a command keeps its end, and says what is missing", () => {
  const long = grow({ ...row, output: "x".repeat(44_000) }, { text: "y".repeat(2000), cut: 16_000, file: "/tmp/18.log" })
  expect(long.output).toHaveLength(30_000)
  expect(long.output.endsWith("y")).toBe(true)
  expect(commandOutcome(long).note).toBe("The first 16,000 characters are not shown. All of it is in /tmp/18.log")
})

test("Links in the output leave the text around them as it is", () => {
  const text = "Open https://example.org/device?code=8f3a.\n<b>waiting</b> (https://example.org/a_(b)) http://example.org"
  const pieces = linked(text)
  expect(pieces.filter((piece) => typeof piece !== "string")).toEqual([{ href: "https://example.org/device?code=8f3a" }, { href: "https://example.org/a_(b))" }])
  expect(pieces.map((piece) => (typeof piece === "string" ? piece : piece.href)).join("")).toBe(text)
})
