// The MCP servers of each client. Every client keeps its own servers and sign-ins. The names here are for
// display, handoffs use the original ones.
import type { Connections as Snapshot, Harness, Server } from "../bridge/data"
import { product } from "../product"
import { Store } from "./store"

const clients: Record<Harness, { name: string; login: string }> = {
  claude: { name: "Claude Code", login: "Use `/mcp` in Claude Code to sign in." },
  codex: { name: "Codex", login: "Sign in with `codex mcp login <server-id>`." },
  agy: { name: "Antigravity", login: "Sign in with `/mcp` for user servers or `/plugin` for plugins." },
}
const access: Record<string, string> = {
  none: product + " agents can't use these servers.",
  full: "Only " + product + " agents with full access can use these servers.",
  all: product + " agents can use these servers.",
}

export type Tone = "" | "on" | "act" | "bad"
type State = [text: string, tone?: Tone, step?: string]
const states: Record<string, State> = {
  connected: ["Connected", "on"],
  configured: ["On, not tested"],
  auth: ["Sign-in required", "act"],
  approval: ["Approval required", "act", "Open Claude Code in this workspace and approve the MCP server."],
  unchecked: ["Workspace untrusted", "act", "Open Claude Code in this workspace and review the trust prompt."],
  denied: ["Rejected"],
  disabled: ["Disabled"],
  failed: ["Failed to connect", "bad", "Check the MCP server with `/mcp` in Claude Code, then retry."],
}
const problems: Record<string, [text: string, step: string]> = {
  missing: ["Not installed", "Install the client, then check again."],
  timeout: ["Check timed out", "Retry the check when the client is ready."],
  config: ["Invalid MCP config", "Fix the JSON in `~/.gemini/config/mcp_config.json`, then retry."],
  workspace: ["No workspace", "Choose a workspace, then check again."],
  failed: ["No response", "Open the client in this workspace, then retry the check."],
}
const codexNames: Record<string, string> = {
  codex_apps: "Codex apps", codex_app: "Codex app", cua_repl: "Computer use", node_repl: "Node.js REPL",
}

const words = (name: string) => name.replaceAll("_", " ").replace(/^./, (first) => first.toUpperCase())

function display(harness: Harness, { name, plugin }: Server): [label: string, source: string] {
  if (harness === "claude") {
    if (name.startsWith("claude.ai ")) return [name.slice(10), "claude.ai connector"]
    const match = /^plugin:([^:]+):([^:]+)$/.exec(name)
    if (match) return [words(match[2]!), match[1] === match[2] ? "plugin" : words(match[1]!) + " plugin"]
  }
  if (harness === "codex" && Object.hasOwn(codexNames, name)) return [codexNames[name]!, name === "codex_apps" ? "built in" : ""]
  // Antigravity lists the user config and enabled plugins in separate commands.
  if (harness === "agy") return [words(name), plugin ? "plugin" : "user"]
  return [words(name), ""]
}

export interface ServerRow {
  id: string
  label: string
  source: string
  text: string
  tone: Tone
  // What to do about it. Text between backticks is code.
  step?: string
  // How many tools it has, once a session has reported them.
  count?: number
  status: string
}

export interface ClientState {
  name: string
  checking: boolean
  // When this was true.
  at?: number
  summary: string
  tone: Tone
  also: string
  rows: readonly ServerRow[]
  // What the client's servers need or allow, with code between backticks.
  notices: string[]
  hints: string[]
}

interface View {
  problem?: [text: string, step: string]
  complete: boolean
  at: number
  rows: ServerRow[]
  workers?: string
  pluginsUnavailable?: boolean
  workspace?: string
  rosetta?: boolean
}

function read(harness: Harness, snapshot: Snapshot, previous: View | undefined): View {
  const { state = "ok", complete = true, checked_ms: at = Date.now(), workspace, rosetta, workers } = snapshot
  const problem = state === "ok" ? undefined : Object.hasOwn(problems, state) ? problems[state] : problems.failed
  const servers = new Map<string, ServerRow>()
  for (const server of Array.isArray(snapshot.servers) ? snapshot.servers : []) {
    if (problem || typeof server?.name !== "string" || server.name === "fern") continue
    const { name: id, status, tools } = server, [label, source] = display(harness, server)
    let [text, tone = "", step] = Object.hasOwn(states, status) ? states[status]! : (["Unknown"] as State)
    if (status === "auth") step = clients[harness].login
    if (status === "configured" && harness === "codex") text = "No tools reported"
    // A check of Claude reads only the health. The tools come from a session.
    const count = status !== "connected" ? undefined : Array.isArray(tools) ? tools.length : previous?.rows.find((row) => row.id === id)?.count
    servers.set(id, { id, label, source, text, tone, step, count, status })
  }
  const rows = [...servers.values()].sort((a, b) => Number(!!b.step) - Number(!!a.step) || a.label.localeCompare(b.label))
  return {
    problem, complete, at, rows, workers, pluginsUnavailable: snapshot.plugins_unavailable,
    workspace: workspace ?? previous?.workspace, rosetta: rosetta ?? previous?.rosetta,
  }
}

function summary(view?: View): [text: string, tone?: Tone, also?: string] {
  if (!view) return ["Not checked"]
  const { rows, problem, complete } = view
  if (problem) return [problem[0], "bad"]
  if (!complete) return ["Partial list", "act"]
  if (!rows.length) return ["No MCP servers"]
  const needs = rows.filter(({ step }) => step).length, connected = rows.filter(({ status }) => status === "connected").length
  const count = connected ? connected + " connected" : ""
  if (needs) return [needs + (needs === 1 ? " requires action" : " require action"), "act", count]
  return [count || rows.length + " listed"]
}

function describe(harness: Harness, view: View | undefined, checking: boolean): ClientState {
  const { name, login } = clients[harness], rows = view?.rows ?? [], [text, tone = "", also = ""] = summary(view)
  const notices: string[] = [], hints: string[] = []
  if (view?.rosetta)
    notices.push("This version of " + name + " is built for Intel. macOS may warn about " + product +
      " when it starts. Install the Apple silicon version before macOS 28.")
  if (view?.problem) hints.push(view.problem[1].replace("the client", name))
  else {
    if (view?.pluginsUnavailable) notices.push("Could not read Antigravity plugins. Check `agy plugin list --json`.")
    else if (view && !view.complete) notices.push("Some MCP servers may be missing. Check the list in " + name + ".")
    const empty = view?.complete && !rows.length
    hints.push((empty ? "No MCP servers. Use" : "Add an MCP server with") + " `" + harness + " mcp add`." +
      (empty || rows.some(({ status }) => status === "auth") ? "" : " " + login))
    if (Object.hasOwn(access, view?.workers ?? "")) hints.push(access[view!.workers!]!)
  }
  return { name, checking, at: view?.at, summary: text, tone, also, rows, notices, hints }
}

const harnesses = Object.keys(clients) as Harness[]

export class Connections {
  readonly state = new Store(this.all(new Map(), new Set()))
  private views = new Map<Harness, View>()
  private checking = new Set<Harness>()
  private epoch = 0

  // Asks a client for its servers. That can start them, so it happens only on demand.
  constructor(private readonly discover: (harness: Harness) => Promise<Snapshot>) {}

  private all(views: Map<Harness, View>, checking: Set<Harness>) {
    return Object.fromEntries(harnesses.map((harness) => [harness, describe(harness, views.get(harness), checking.has(harness))])) as Record<Harness, ClientState>
  }

  private draw() {
    this.state.set(this.all(this.views, this.checking))
  }

  private keep(snapshot: Snapshot, harness: Harness) {
    // A session leaves out the workspace. A check supplies it, until the session changes.
    const { workspace } = snapshot
    for (const [other, view] of this.views) if (workspace && view.workspace && view.workspace !== workspace) this.views.delete(other)
    this.views.set(harness, read(harness, snapshot, this.views.get(harness)))
  }

  // What the running client reported.
  observe(snapshot: Snapshot) {
    if (!harnesses.includes(snapshot.harness!)) return
    this.keep(snapshot, snapshot.harness!)
    this.draw()
  }

  // A new session or workspace. A late reply must not bring the old answers back.
  reset() {
    this.epoch++
    this.views.clear()
    this.checking.clear()
    this.draw()
  }

  async check(harness: Harness) {
    if (this.checking.has(harness)) return
    const { epoch } = this
    this.checking.add(harness)
    this.draw()
    let snapshot: Snapshot
    try {
      snapshot = (await this.discover(harness)) ?? { state: "failed" }
    } catch {
      // The reason can quote the client's setup.
      snapshot = { state: "failed" }
    }
    if (epoch !== this.epoch) return
    this.checking.delete(harness)
    this.keep(snapshot, harness)
    this.draw()
  }
}
