// What a turn did, in words: tool calls, their details, and how long they took.
import type { CallStatus, Item, Source } from "../bridge/data"
import { product } from "../product"

const operations: Record<string, [label: string, verb: string]> = {
  commandExecution: ["Run command", "Running command"], fileChange: ["Edit files", "Editing files"],
  webSearch: ["Search web", "Searching the web"], imageView: ["View image", "Viewing image"],
  openPage: ["Open page", "Opening page"], findInPage: ["Search page", "Searching page"],
  browser: ["Browser", "Using the browser"], computer: ["Computer", "Using the computer"],
  imageGeneration: ["Generate image", "Generating image"], contextCompaction: ["Compact context", "Compacting context"],
  collabAgentToolCall: ["Agent", "Coordinating agents"],
  enteredReviewMode: ["Start review", "Starting review"], exitedReviewMode: ["End review", "Ending review"],
  read: ["Read file", "Reading file"], write: ["Write file", "Writing file"], edit: ["Edit file", "Editing file"],
  grep: ["Search files", "Searching files"], glob: ["Find files", "Finding files"], list_dir: ["List files", "Listing files"],
  webfetch: ["Fetch page", "Fetching page"], tasks: ["Tasks", "Coordinating agents"],
}
const aliases: Record<string, string> = {
  bash: "commandExecution", run_command: "commandExecution", view_file: "read", read_file: "read",
  grep_search: "grep", find_by_name: "glob", write_to_file: "write", replace_file_content: "edit",
  multi_replace_file_content: "edit", notebookedit: "edit", apply_patch: "edit", generate_image: "imageGeneration",
  websearch: "webSearch", search_web: "webSearch", web_search: "webSearch",
  read_url_content: "webfetch", web_fetch: "webfetch",
  agent: "collabAgentToolCall", task: "collabAgentToolCall", invoke_subagent: "collabAgentToolCall",
}
const places = /\b(?:(cua\b|computer)|browser|chrome|playwright|puppeteer|selenium)/i
const join = (...parts: string[]) => parts.filter(Boolean).join(" · ")

export interface Operation {
  label: string
  // The same action while it runs.
  verb: string
  detail: string
  command: string
  target: string
  // The provider's own name for the tool.
  tool: string
  // The kind of action, for whoever draws it: a key of `operations`, "browser", "computer", "heldout" or "tool".
  icon: string
}

export function operation({ kind, action: step, text = "", target = "", worker = "", model = "" }: Item): Operation {
  if (kind && Object.hasOwn(operations, kind)) {
    // Codex reports an opened page as a kind of web search.
    const icon = step === "openPage" || step === "findInPage" ? step : kind
    const [label, verb] = operations[icon]!
    const command = kind === "commandExecution" ? text : ""
    if (kind === "fileChange") target ||= text.replace(/^Edited /, "")
    if (kind === "enteredReviewMode" || kind === "exitedReviewMode") target ||= text
    const agent = kind === "collabAgentToolCall" ? text.replace(/^Agent · /, "") : ""
    const detail = agent ? join(target || agent, worker, model) : command || target
    return { label, verb, detail, command, target, tool: agent || kind, icon }
  }
  const [prefix = "", suffix = ""] = text.split(" · ")
  const mcp = text.match(/^mcp__(.+?)__(.+)$/)
  const server = mcp?.[1] || (kind === "mcpToolCall" ? prefix : "")
  const name = mcp?.[2] || (server || kind === "dynamicToolCall" ? suffix : prefix) || "Tool"
  const tool = kind === "dynamicToolCall" ? name : text
  const action = name.replaceAll("_", " ").trim() || "Tool"
  if (server.toLowerCase() === "heldout")
    return { label: product, verb: product + " · " + action, detail: join(action, target, worker, model), command: "", target, tool, icon: "heldout" }
  const place = places.exec((server + " " + name).replace(/[_-]+/g, " "))
  if (place) {
    const icon = place[1] ? "computer" : "browser", [label, verb] = operations[icon]!
    return { label, verb, detail: join(action.replace(/^browser /, ""), target), command: "", target, tool, icon }
  }
  const id = name.toLowerCase()
  const key = Object.hasOwn(aliases, id) ? aliases[id]! : id
  const known = Object.hasOwn(operations, key) ? operations[key]! : null
  const [label, verb] = known ?? [action, "Using " + action]
  const delegated = key === "collabAgentToolCall" || key === "tasks"
  const detail = (delegated ? join(target, suffix, worker, model) : target) || server || (!kind && suffix) || ""
  return {
    label, verb, detail, command: key === "commandExecution" ? target : "", target,
    tool: tool && tool !== "Tool" ? tool : "Unspecified", icon: known ? key : "tool",
  }
}

export function duration(ms: number) {
  const seconds = Math.floor(Math.max(ms, 0) / 1000)
  if (seconds < 60) return seconds + "s"
  const minutes = Math.floor(seconds / 60)
  return (minutes >= 60 ? Math.floor(minutes / 60) + "h " : "") + (minutes % 60) + "m " + (seconds % 60) + "s"
}

export function usageText(usage?: { input?: number; output?: number }) {
  const count = (value?: number) => (Number.isSafeInteger(value) && value! >= 0 ? value!.toLocaleString() : "")
  const input = count(usage?.input), output = count(usage?.output)
  return [input && "↑ " + input, output && "↓ " + output].filter(Boolean).join("  ")
}

export const imageCount = (n: number) => n + (n === 1 ? " image" : " images")

// The start and the end of a long text, on one line.
export function preview(detail: string) {
  const text = detail.replace(/\s+/g, " ").trim(), chars = [...text]
  return chars.length <= 56 ? text : chars.slice(0, 32).join("") + "…" + chars.slice(-20).join("")
}

export const outcomes: Record<CallStatus, string> = {
  inProgress: "Running", completed: "Succeeded", failed: "Failed", declined: "Declined",
  interrupted: "Interrupted", unknown: "No result reported",
}

// What is known about a call. Only fields made for display come in.
export interface Call {
  id: string
  kind?: string
  action?: string
  text?: string
  target?: string
  report?: string
  worker?: string
  model?: string
  error?: string
  more?: number
  durationMs?: number
  exitCode?: number
  args?: [label: string, value: string][]
  sources?: Source[]
}

function source(row: unknown): Source {
  const { title, url } = (row ?? {}) as Partial<Record<keyof Source, unknown>>
  let href = ""
  try {
    const page = new URL(url as string)
    if (page.protocol === "https:" && !page.username && !page.password) href = page.href
  } catch { /* The title still names the source. */ }
  return { title: typeof title === "string" ? title.trim() : "", url: href }
}

const isText = (value: unknown): value is string => typeof value === "string" && !!value
const whole = (value: unknown, least = -Infinity): value is number => Number.isSafeInteger(value) && (value as number) >= least

// A completion can omit fields from the start, so they stay.
export function updateCall(call: Call, item: Item): Call {
  const next = { ...call }
  for (const key of ["kind", "action", "text", "target", "report", "worker", "model", "error"] as const) {
    const value = item[key]
    if (isText(value) && value.trim()) next[key] = value
  }
  if (next.target === item.target) next.more = whole(item.more, 1) ? item.more : 0
  if (whole(item.durationMs, 0)) next.durationMs = item.durationMs
  if (whole(item.exitCode)) next.exitCode = item.exitCode
  if (Array.isArray(item.args))
    next.args = item.args.filter((row): row is [string, string] => Array.isArray(row) && row.length === 2 && row.every(isText))
  if (Array.isArray(item.sources)) next.sources = item.sources.map(source).filter(({ title, url }) => title || url)
  return next
}

const settled = ["completed", "failed", "declined"]
// A start that arrives late cannot reopen a call with a result.
export function nextStatus(known: CallStatus | undefined, reported: string | null | undefined, running: boolean): CallStatus {
  const status = (known && settled.includes(known) && reported === "inProgress" ? known : reported) || known || (running ? "inProgress" : "unknown")
  return Object.hasOwn(outcomes, status) ? (status as CallStatus) : "unknown"
}

export type Detail = { key: string; label: string } & ({ value: string } | { sources: Source[] })

// The facts about a call, in reading order. `elapsed` is what the page measured, if the client reports nothing.
export function callDetails(call: Call, { command, target, tool }: Operation, elapsed = ""): Detail[] {
  const { args = [], report, sources = [], worker, model, error, durationMs: ms, exitCode } = call
  const time = ms == null ? elapsed : ms < 1000 ? ms + " ms" : ms < 60000 ? ms / 1000 + "s" : duration(ms)
  const extra = args.filter(([, value]) => value !== command)
  const listed = extra.some(([, value]) => value === target || value.startsWith(target + "\n"))
  const field = (label: string, value: string | undefined, key = label): Detail[] => (value ? [{ key, label, value }] : [])
  return [
    ...field("Command", command),
    ...field("Target", listed || target === command || target === tool ? "" : target),
    ...extra.flatMap(([label, value]) => field(label, value, "argument/" + label)),
    ...field("Result", report),
    ...(sources.length ? [{ key: "Sources", label: "Sources", sources }] : []),
    ...field("Agent", worker), ...field("Model", model), ...field("Error", error), ...field("Tool", tool),
    ...field("Duration", time), ...field("Exit code", exitCode?.toString()),
  ]
}

// What the row of a call shows next to its name.
export const callPreview = (call: Call, { detail }: Operation) => preview(detail) + (call.more ? " +" + call.more : "")

function example(call: Call, status: CallStatus) {
  const act = operation(call), shown = callPreview(call, act), done = status === "completed"
  if (!shown) return preview(act.label)
  if (act.icon === "webSearch")
    return (done ? "Searched the web for" : "Web search") + " “" + preview(act.detail) + "”" + (call.more ? " +" + call.more : "")
  if (act.icon === "commandExecution") return (done ? "Ran " : "Command · ") + shown
  return act.label + " · " + shown
}

// One line for calls in a row, from the first three. `bad` counts the ones without a good end.
export function summarize(sample: readonly { call: Call; status: CallStatus }[], total: number, bad: number) {
  const max = total === 1 ? 104 : total === 2 ? 44 : 24
  const examples = sample.map(({ call, status }) => {
    const words = [...example(call, status)]
    return words.length > max ? words.slice(0, max - 1).join("") + "…" : words.join("")
  })
  const title = (total > 1 ? total + " calls · " : "") + examples.join("  ·  ") + (total > 3 ? " +" + (total - 3) : "") + (bad ? " · Check results" : "")
  return { title, caption: total > 1 && !bad ? total + " tool calls" : title }
}
