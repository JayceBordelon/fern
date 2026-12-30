// @vitest-environment happy-dom
import { beforeEach, describe, expect, test, vi } from "vitest"
import { invoke } from "@tauri-apps/api/core"
import { BridgeError, tauri } from "../src/bridge/bridge"
import { family, modelName } from "../src/lib/models"
import { Connections } from "../src/state/connections"
import { Edits } from "../src/state/edits"
import { History, describeRow } from "../src/state/history"
import { Settings, awakeNote, followAppearance } from "../src/state/settings"
import { Terminal } from "../src/state/terminal"
import { handClock } from "./clock"
import { FakeBridge } from "./page"

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }))
const tick = () => new Promise((resolve) => setTimeout(resolve))
beforeEach(() => localStorage.clear())

test("The bridge hands on arguments and results, and gives every refusal one form", async () => {
  vi.mocked(invoke).mockResolvedValueOnce(null)
  await tauri.invoke("follow", { run: "r1" })
  expect(invoke).toHaveBeenCalledWith("follow", { run: "r1" })
  for (const [reason, text, code] of [["No daemon.", "No daemon.", undefined], [{ message: "Busy.", code: "busy", agents: [] }, "Busy.", "busy"], [new Error("Lost."), "Lost.", undefined]] as const) {
    vi.mocked(invoke).mockRejectedValueOnce(reason)
    const error = await tauri.invoke("chat_info").catch((error) => error)
    expect([error instanceof BridgeError, String(error), error.code]).toEqual([true, text, code])
  }
})

test.each([
  ["claude-opus-5-6", "Opus 5.6", "opus"], ["agy:claude-sonnet-5", "Sonnet 5", "sonnet"], ["gpt-6.3-astra", "Astra 6.3", "gpt"], ["gemini-4-neon", "Neon", "gemini"], ["<b>", "<b>", "other"],
])("A model has a short name and a family: %s", (id, name, kin) => expect([modelName(id), family(id)]).toEqual([name, kin]))

describe("Settings", () => {
  const hint = "With the lid closed, keep it on a hard surface, not in a bag."
  test("Sleep follows the daemon only while Settings is open", async () => {
    const { timers, pass } = handClock(), bridge = new FakeBridge(), settings = new Settings(bridge, timers)
    let answer: unknown = { mode: "closed", lid: true, state: "Awake", note: "Battery at 20 percent." }
    bridge.answers.awake = () => answer ?? Promise.reject("No daemon.")
    bridge.answers.results = () => ({ on: true })
    settings.setOpen(true)
    await tick()
    expect([settings.awake.get().disabled, awakeNote(settings.awake.get().value!)]).toEqual([false, "Awake\nBattery at 20 percent.\n" + hint])
    answer = null
    pass(2000)
    await tick()
    expect(settings.awake.get()).toMatchObject({ disabled: true, problem: "No daemon." })
    settings.setOpen(false)
    pass(9000)
    await tick()
    expect(bridge.calls.filter(({ name }) => name === "awake")).toHaveLength(2)
  })

  test("A new choice wins over an answer that is still on its way", async () => {
    const bridge = new FakeBridge(), settings = new Settings(bridge, handClock().timers), waiting: (() => void)[] = []
    bridge.answers.awake = ({ mode }) => new Promise((resolve) => waiting.push(() => resolve({ mode: mode ?? "open", lid: true, state: "" })))
    void settings.setAwake()
    const chosen = settings.setAwake("closed")
    waiting[1]!()
    await chosen
    waiting[0]!()
    await tick()
    expect(settings.awake.get().value!.mode).toBe("closed")
  })

  test("A failed change puts the switch back", async () => {
    const bridge = new FakeBridge(), settings = new Settings(bridge, handClock().timers), state = settings.results.get
    let down = false
    bridge.answers.results = ({ on = true }) => (down ? Promise.reject("No daemon.") : { on })
    await settings.setResults()
    await settings.setResults(false)
    expect(state()).toEqual({ value: false, disabled: false, problem: "" })
    down = true
    await settings.setResults(true)
    expect(state()).toEqual({ value: false, disabled: false, problem: "No daemon." })
    await settings.setResults()
    expect(state()).toEqual({ value: false, disabled: true, problem: "No daemon." })
  })

  test.each<[() => unknown, boolean]>([[() => true, true], [() => false, false], [() => Promise.reject("gone"), false]])("Only the Intel app on Apple silicon links the other download", async (answer, shown) => {
    const bridge = new FakeBridge(), settings = new Settings(bridge, handClock().timers)
    Object.assign(bridge.answers, { translated: answer, download_native: () => Promise.reject("Could not open the browser."), dock_icon: () => null, recent_failures: () => [] })
    await settings.checkTranslated()
    expect(settings.translated.get().shown).toBe(shown)
    await settings.downloadNative()
    expect(settings.translated.get().problem).toBe("Could not open the browser.")
    // Outside macOS there is no Dock.
    await settings.setDockIcon()
    await settings.loadFailures()
    expect([settings.dockIcon.get().disabled, settings.failures.get().problem]).toEqual([true, "No desktop failures recorded."])
  })

  test("The window is dark until the user chooses, and follows the system on request", () => {
    const night = Object.assign(new EventTarget(), { matches: false }), root = document.createElement("html")
    const mode = followAppearance(root, night as never), shown = () => root.dataset.appearance
    expect(shown()).toBe("dark")
    mode.set("system")
    expect(shown()).toBe("light")
    night.matches = true
    night.dispatchEvent(new Event("change"))
    expect(shown()).toBe("dark")
    mode.set("light")
    expect([shown(), localStorage.getItem("fern.appearance.v1"), followAppearance(root, night as never).get()]).toEqual(["light", "light", "light"])
  })
})

describe("History", () => {
  test("Pages follow each other, and a workspace change discards a late one", async () => {
    const asked: any[] = [], answers: ((data: unknown) => void)[] = []
    const history = new History((body) => new Promise((resolve) => {
      asked.push(body)
      answers.push(resolve)
    })), state = history.state.get
    const page = (from: number, length: number) => ({ items: Array.from({ length }, (_, i) => ({ seq: from + i, kind: "tool", text: "CANARY" })) })
    const first = history.search(" npm ")
    answers[0]!(page(1, 40))
    await first
    expect([state().more, state().status]).toEqual([true, "40 events"])
    const second = history.more()
    answers[1]!(page(41, 2))
    await second
    expect([state().more, state().status, asked[1]]).toEqual([false, "42 events", { op: "search", query: "npm", after: 40, limit: 40 }])
    const late = history.more()
    history.reset()
    answers[2]!(page(1, 1))
    await late
    expect(state()).toEqual({ rows: [], status: "", more: false })
  })

  test("A row shows only what it may, and erasing reads the empty list again", async () => {
    expect(describeRow({ kind: "tool.started", tool: "<script>", harness: "codex", text: "CANARY" } as never)).toEqual({ title: "tool.started · <script>", detail: "codex" })
    const ops: string[] = []
    const history = new History(async ({ op }) => {
      ops.push(op)
      return op === "export" ? { count: 3 } : { items: [] }
    })
    await history.export()
    expect(history.state.get().status).toBe("Exported 3 events.")
    await history.erase()
    expect([ops, history.state.get().status]).toEqual([["export", "delete", "search"], "No matching events."])
  })
})

describe("Connections", () => {
  const server = (name: string, status = "connected", tools?: string[]) => ({ name, status, tools })
  function setup() {
    const asked: { resolve: (snapshot: any) => void; reject: (reason: unknown) => void }[] = []
    const connections = new Connections(() => new Promise((resolve, reject) => asked.push({ resolve, reject })))
    return {
      connections, asked, client: (harness: "claude" | "codex" | "agy") => connections.state.get()[harness],
      async check(harness: "claude" | "codex" | "agy", snapshot: unknown) {
        const done = connections.check(harness), request = asked.at(-1)!
        if (snapshot instanceof Error) request.reject(snapshot)
        else request.resolve(snapshot)
        await done
      },
    }
  }

  test.each([
    ["claude", "full", "Only Heldout agents with full access can use these servers.", /`claude mcp add`.*`\/mcp`/], ["codex", "none", "Heldout agents can't use these servers.", /`codex mcp add`.*`codex mcp login <server-id>`/],
    ["agy", "all", "Heldout agents can use these servers.", /`agy mcp add`.*`\/plugin`/],
  ] as const)("%s has its own setup and agent access", (harness, workers, access, setupHint) => {
    const { connections, client, asked } = setup()
    expect(client(harness)).toMatchObject({ summary: "Not checked", hints: [expect.stringMatching(setupHint)] })
    connections.observe({ harness, workers, servers: [server("docs")] } as never)
    expect([client(harness).hints[1], asked]).toEqual([access, []])
  })

  test("Only one check runs per client, and a reset drops late replies", async () => {
    const { connections, asked, client } = setup(), late = connections.check("claude")
    await connections.check("claude")
    expect([asked.length, client("claude").checking, client("agy").checking]).toEqual([1, true, false])
    connections.reset()
    const next = connections.check("claude")
    asked[0]!.resolve({ servers: [server("old")] })
    await late
    expect(client("claude")).toMatchObject({ checking: true, rows: [] })
    asked[1]!.resolve({ servers: [], workspace: "new" })
    await next
    expect(client("claude")).toMatchObject({ checking: false, summary: "No MCP servers", hints: ["No MCP servers. Use `claude mcp add`."] })
  })

  test("Only names, source, status and counts appear, with what needs action first", async () => {
    const { client, check } = setup(), secret = { url: "CANARY", command: "CANARY", env: { TOKEN: "CANARY" } }
    await check("claude", { servers: [
      server("archived", "disabled"), server("<b>notes</b>", "constructor"), server("plugin:slack:slack"), server("unreachable", "failed"), server("workspace", "unchecked"),
      server("project_docs", "approval"), server("claude.ai Gmail", "auth"), server("personal", "denied"), server("fern"), { name: { CANARY: 1 } },
    ].map((one) => ({ ...one, ...secret })) })
    expect(client("claude")).toMatchObject({ summary: "4 require action", also: "1 connected", tone: "act" })
    expect(client("claude").rows.map(({ label, source, text, tone, step }) => [label, source, text, tone, !!step])).toEqual([
      ["Gmail", "claude.ai connector", "Sign-in required", "act", true], ["Project docs", "", "Approval required", "act", true], ["Unreachable", "", "Failed to connect", "bad", true],
      ["Workspace", "", "Workspace untrusted", "act", true], ["<b>notes</b>", "", "Unknown", "", false], ["Archived", "", "Disabled", "", false],
      ["Personal", "", "Rejected", "", false], ["Slack", "plugin", "Connected", "on", false],
    ])
    await check("codex", { servers: [server("codex_apps", "connected", ["CANARY"]), server("GitHub", "auth"), server("github", "configured")] })
    expect(client("codex").rows.map(({ id, label, source, text, count }) => [id, label, source, text, count])).toEqual([
      ["GitHub", "GitHub", "", "Sign-in required", undefined], ["codex_apps", "Codex apps", "built in", "Connected", 1], ["github", "Github", "", "No tools reported", undefined]])
    await check("agy", { servers: [server("github", "configured"), { ...server("maps", "configured"), plugin: true }] })
    expect(client("agy").rows.map(({ source, text }) => [source, text])).toEqual([["user", "On, not tested"], ["plugin", "On, not tested"]])
    expect(JSON.stringify([client("claude"), client("codex")])).not.toMatch(/CANARY/)
  })

  test.each<[unknown, string, RegExp]>([
    [{ complete: false, plugins_unavailable: true, servers: [server("files", "configured")] }, "Partial list", /Could not read Antigravity plugins.*`agy plugin list --json`/],
    [{ complete: false, servers: [] }, "Partial list", /Some MCP servers may be missing/], [new Error("CANARY"), "No response", /Open Antigravity/], [null, "No response", /Open Antigravity/],
    [{ state: "constructor" }, "No response", /Open Antigravity/], [{ state: "failed", error: "CANARY" }, "No response", /Open Antigravity/], [{ state: "config" }, "Invalid MCP config", /Fix the JSON/],
    [{ state: "workspace" }, "No workspace", /Choose a workspace/], [{ state: "timeout" }, "Check timed out", /Retry the check/], [{ state: "missing" }, "Not installed", /Install Antigravity/],
  ])("A failed or incomplete check never claims an empty client: %#", async (snapshot, summary, fix) => {
    const { client, check } = setup()
    await check("agy", snapshot)
    const { notices, hints } = client("agy"), text = [...notices, ...hints].join(" ")
    expect(client("agy").summary).toBe(summary)
    expect(text).toMatch(fix)
    expect(text).not.toMatch(/No MCP servers|CANARY/)
  })

  test("A check keeps the tool counts of the session by exact name, in this workspace and while connected", async () => {
    const { connections, client, check } = setup(), name = "claude.ai Drive"
    const report = (tools: string[]) => connections.observe({ harness: "claude", servers: [server(name, "connected", tools)] } as never)
    const look = (status = "connected", workspace = "one") => check("claude", { workspace, servers: [server(name, status), server("drive")] })
    const counts = () => client("claude").rows.map(({ count }) => count)
    for (const [tools, count] of [[["a", "b"], 2], [[], 0]] as const) {
      report([...tools])
      await look()
      expect(counts()).toEqual([count, undefined])
    }
    await look("disabled")
    await look()
    expect(counts()).toEqual([undefined, undefined])
    report(["a"])
    connections.observe({ harness: "codex", workspace: "one", servers: [server(name)], rosetta: true } as never)
    expect(client("codex").notices[0]).toMatch(/built for Intel.*macOS 28/)
    await look("connected", "two")
    expect([counts(), client("codex").rows]).toEqual([[undefined, undefined], []])
  })
})

test("Diffs load for the calls in view and follow changes in the folder of the Orchestrator", async () => {
  const { timers, pass } = handClock(), bridge = new FakeBridge(), edits = new Edits(bridge, timers)
  let text = "@@ -1 +1 @@\n-a\n+b\n"
  bridge.answers.code_preview = () => text
  edits.reset("r")
  const a = edits.watch("/work/a.rs"), again = edits.watch("/work/a.rs"), b = edits.watch("b.rs")
  await tick()
  expect([bridge.calls.length, a.edit.get()]).toEqual([2, expect.objectContaining({ plus: 1, minus: 1, problem: "" })])
  const drawn = a.edit.get()
  edits.change({ agent_id: "w1", path: "a.rs" })
  edits.change({ agent_id: "lead", path: "a.rs" })
  edits.change({ agent_id: "lead", path: "a.rs" })
  pass(100)
  await tick()
  expect([bridge.calls.length, a.edit.get() === drawn]).toEqual([3, true])
  b.release()
  again.release()
  text = "@@ -1 +1 @@\n-a\n+c\n"
  edits.change()
  pass(100)
  await tick()
  expect([bridge.calls.length, a.edit.get() === drawn]).toEqual([4, false])
  bridge.answers.code_preview = () => Promise.reject("Gone.")
  edits.change()
  pass(100)
  await tick()
  expect(a.edit.get()!.problem).toBe("Gone.")
})

test("The terminal keeps the order of keys and closes what opened too late", async () => {
  const bridge = new FakeBridge(), errors: unknown[] = [], terminal = new Terminal(bridge, (reason) => errors.push(reason)), out: number[] = []
  const options = { mode: "login", workspace: "/work", driver: "claude", model: "", effort: "", cols: 80, rows: 24 } as const
  terminal.output = (bytes) => out.push(...bytes)
  await terminal.start()
  let finish = () => {}
  bridge.answers.console_input = ({ data }) => (data === "a" ? new Promise<void>((resolve) => (finish = resolve)) : null)
  await terminal.open("Sign in", options)
  terminal.input("a")
  terminal.input("b")
  await tick()
  const typed = () => bridge.calls.filter(({ name }) => name === "console_input").map(({ args }) => args.data)
  expect(typed()).toEqual(["a"])
  finish()
  await tick()
  expect(typed()).toEqual(["a", "b"])
  bridge.emit("console-event", { type: "output", key: 9, bytes: [1] } as never)
  bridge.emit("console-event", { type: "output", key: 1, bytes: [2] } as never)
  bridge.emit("console-event", { type: "exit", key: 1, code: 3 } as never)
  expect([out, terminal.state.get()]).toEqual([[2], { title: "Sign in", done: true, note: "Session ended · 3" }])
  await terminal.close()
  let open = () => {}
  bridge.answers.console_open = () => new Promise<void>((resolve) => (open = resolve))
  const late = terminal.open("Sign in", options)
  await terminal.close()
  open()
  await late
  expect([bridge.calls.at(-1)!.name, terminal.state.get(), errors]).toEqual(["console_close", null, []])
  bridge.answers.console_open = () => Promise.reject("No client.")
  await terminal.open("Sign in", options)
  expect([terminal.state.get(), errors.map(String)]).toEqual([null, ["No client."]])
})
