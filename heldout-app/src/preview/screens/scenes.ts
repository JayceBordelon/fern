// Every screen in every state, with an address of its own. The start page lists them, and tests/screens.test.ts opens each one.
import type { CommandRow, ViewRequest } from "@app/bridge/data"
import type { Log, Printout } from "@app/state/screens"
import { Store } from "@app/state/store"
import { strays } from "../chats/release"
import type { Session } from "../session"
import type { Trouble } from "./clients"
import { projects } from "./documents"
import { never, refuse, type Options } from "./made"

export interface Scene {
  // After the name of the screen, as in `#/settings?state=loading`. The usual state has none.
  state: string
  label: string
  options?: Options
  // The chat behind it, if that is not the running job or one that stands still.
  chat?: string
  // How wide the window is, for a state that depends on it.
  width?: number
  // Opens it, and whatever has to happen before the state is there.
  play?: (session: Session) => void
  // The buttons to press after that.
  clicks?: readonly string[]
}

const silent = "The daemon does not answer."
const waits: Options = { chats: never, answers: { awake: never, results: never, dock_icon: never, local_data: never, recent_failures: never, agent_failures: never } }
const refuses: Options = { chats: refuse(silent), answers: { awake: refuse(silent), results: refuse(silent), local_data: refuse(silent), recent_failures: refuse(silent), agent_failures: refuse("Could not count the failures.") } }

type Waits = NonNullable<Options["waiting"]>
type Name = "settings" | "personalization"
const on = (name: Name) => (state: string, label: string, options?: Options, clicks?: readonly string[]): Scene =>
  ({ state, label, play: ({ app: { screens } }) => screens.open(name), ...(options ? { options } : {}), ...(clicks ? { clicks } : {}) })
const settings = on("settings"), personalization = on("personalization")
// Every client has been asked for its servers.
const connections = (state: string, label: string, options: Options = {}): Scene => ({ state, label, options, play: ({ app: { screens, session } }) => {
  screens.open("connections")
  for (const harness of ["claude", "codex", "agy"] as const) void session.connections.check(harness)
} })
const trouble = (state: Trouble, label: string) => connections(state, label, { trouble: state })
const log = (state: string, label: string, list: Log, options?: Options, clicks?: readonly string[]): Scene =>
  ({ state, label, play: ({ app: { screens } }) => screens.open("history", { list }), ...(options ? { options } : {}), ...(clicks ? { clicks } : {}) })
// Somebody comes back from the browser after a while, or nobody does.
const google = "Continue with Google", soon = 4000, nobody = Infinity
const welcome = (state: string, label: string, signedOut: number | string, ...clicks: readonly string[]): Scene => ({ state, label, options: { signedOut, first: true }, clicks })
const file = (state: string, label: string, request?: ViewRequest, options?: Options, clicks?: readonly string[]): Scene =>
  ({ state, label, play: ({ app: { screens } }) => screens.open("viewer", request), ...(options ? { options } : {}), ...(clicks ? { clicks } : {}) })

const passed = (n: number) => ` \u001b[32m✓\u001b[39m tests/queue/${["claim", "retry", "dead", "listen", "switch"][n % 5]}.test.ts > case ${n + 1} ${(n * 7) % 43 + 2} ms`
const failing = `$ vitest run
${Array.from({ length: 140 }, (_, n) => passed(n)).join("\n")}
 \u001b[31m✗\u001b[39m tests/queue/claim.test.ts > two workers never get the same job 5003 ms
   Error: Test timed out in 5000 ms.
   See https://vitest.dev/config/testtimeout to give it more time.

 Test Files  1 failed, 20 passed (21)
      Tests  1 failed, 257 passed (258)
`
const printout = (state: string, label: string, row: Partial<CommandRow>, live = false): Scene => ({ state, label, play: ({ app: { screens }, host }) => {
  const command = new Store({ row: { type: "command", id: "c1", command: "pnpm test --run", status: "done", code: 0, output: "", ...row } as const })
  const stop = () => command.set({ row: { ...command.get().row, status: "stopped" } })
  const shown: Printout = live ? { command, stop } : { command }
  screens.open("output", shown)
  if (!live) return
  let n = 0
  const next = () => {
    const { row: now } = command.get()
    if (now.status !== "running") return
    command.set({ row: { ...now, output: `${now.output}${passed(n++)}\n` } })
    host.later(400, next)
  }
  next()
} })

const changed = "src/queue/claim.ts"

const step = { id: "f1", text: "Then write down how to switch back, step by step.", status: "queued" }
const pictures = { id: "f2", text: "The dashboard looks like this now. Is the drop at noon the switch?", images: 2, status: "queued" }
const three: Waits["items"] = [step, pictures, { id: "f3", text: "!pnpm bench --workers 64", command: true, status: "queued" }]
const texts: Waits["items"] = [step, pictures, { id: "f3", text: "Put it into docs/switch-over.md, at most 40 lines.", status: "queued" }]
const oneText = { model: "claude-haiku-5-5", text: "Write down in docs/switch-over.md how to switch back, step by step, in at most 40 lines. Also look at the two images of the dashboard: is the drop at noon the switch?" }
const waiting = (state: string, label: string, hold: string, items: Waits["items"], options?: Options, ...clicks: readonly string[]): Scene =>
  ({ state, label, options: { waiting: { hold, items }, ...options }, clicks })

const choose = "Opus 5.6 High, model and effort of the Orchestrator", line = "Neon took over from Opus 5.6 · "
const change = (state: string, label: string, options: Options, ...clicks: readonly string[]): Scene => ({ state, label, options: { busy: true, ...options }, clicks: [choose, ...clicks] })
const now = ["Neon", "Stop this turn and switch now"]

// The panel is at its narrowest in the second one, and one line stands in its place in the third.
const agents: readonly Scene[] = [
  { state: "", label: "On different models", chat: "many" }, { state: "narrow", label: "In a narrow window", chat: "many", width: 860 },
  { state: "line", label: "Without room for the panel", chat: "many", width: 640 },
  { state: "left", label: "Most of the work is over", chat: "release", play: ({ host }) => strays(host) },
  { state: "checks", label: "Only checks are left", chat: "checking" },
]

export const places: readonly { screen: string; label: string; scenes: readonly Scene[] }[] = [
  { screen: "welcome", label: "First start", scenes: [
    welcome("", "Nobody is signed in", soon), welcome("waiting", "Waits for the browser", nobody, google), welcome("cancelled", "Cancelled", nobody, google, "Cancel"),
    welcome("timed-out", "Timed out", "No sign-in arrived within 5 minutes.", google), welcome("offline", "No network", "Could not reach the sign-in server. Check your connection.", google),
    welcome("busy", "Server is busy", "The sign-in server is busy. Try again in a minute.", google), welcome("browser", "Browser did not open", "Could not open your browser.", google),
    welcome("refused", "Refused", "The sign-in did not finish.", google), welcome("signed-in", "Signed in", 0, google),
  ] },
  { screen: "settings", label: "Settings", scenes: [
    settings("", "Usual"), settings("loading", "Loading", waits), settings("error", "Error", refuses), settings("no-lid", "Computer without a lid", { lid: false }),
    settings("busy", "During a reply, on the wrong chip", { busy: true, answers: { translated: () => true } }),
    settings("signed-out", "Nobody is signed in", { signedOut: soon }), settings("signing-in", "Signing in", { signedOut: nobody }, [google]),
    settings("sign-out", "Sign out?", {}, ["Sign out…"]), settings("results", "Delete the results?", {}, ["Keep results of tasks"]), settings("clear", "Clear the permissions?", {}, ["Clear…"]), settings("stop", "Stop everything?", {}, ["Stop…"]),
  ] },
  { screen: "personalization", label: "Personalization", scenes: [
    personalization("", "Usual"), personalization("empty", "Empty", { empty: true }), personalization("loading", "Loading", waits), personalization("error", "Error", refuses),
    personalization("new", "New note", {}, ["New note"]), personalization("edit", "Edit a note", {}, ["Actions for the note Use pnpm instead of npm.", "Edit"]),
    personalization("conflict", "Two notes disagree", {}, ["Save as note: Use npm in the examples of the docs."]), personalization("delete", "Delete a note?", {}, ["Actions for the note Use pnpm instead of npm.", "Delete…"]),
    personalization("changed", "Changed meanwhile", { raced: true }, ["Actions for the note Use pnpm instead of npm.", "Edit", "Save"]),
    personalization("reset", "Start over?", {}, ["Reset…"]), personalization("kept", "Files that a reset leaves", {}, ["Reset…", "Everything"]),
  ] },
  { screen: "history", label: "History", scenes: [
    log("", "Event log", "events"), log("empty", "Event log, empty", "events", { empty: true }), log("loading", "Event log, loading", "events", waits), log("error", "Event log, error", "events", refuses),
    log("delete", "Delete the events?", "events", {}, ["Delete…"]), log("failures", "Failure history", "failures"), log("no-failures", "Failure history, empty", "failures", { empty: true }),
    log("failures-loading", "Failure history, loading", "failures", waits), log("failures-error", "Failure history, error", "failures", refuses),
    log("chats", "Earlier chats", "chats"), log("no-chats", "Earlier chats, empty", "chats", { empty: true }), log("chats-loading", "Earlier chats, loading", "chats", waits), log("chats-error", "Earlier chats, error", "chats", refuses),
  ] },
  { screen: "connections", label: "Connections", scenes: [
    connections("", "Usual"),
    connections("checking", "Checking", { answers: { client_status: never, discover_connections: never } }), trouble("signed-out", "Signed out"), trouble("missing", "Not installed"), trouble("failed", "No answer"), trouble("used-up", "Limit used up"),
  ] },
  { screen: "agents", label: "Agents and their models", scenes: agents },
  { screen: "waiting", label: "Waiting messages", scenes: [
    waiting("", "Paused, nobody was signed in", "signed_out", [step]), waiting("signed-out", "Nobody is signed in", "signed_out", [step], { signedOut: soon }), waiting("signing-in", "Signing in", "signed_out", [step], { signedOut: nobody }, google),
    waiting("queued", "Three behind a reply", "busy", three), waiting("stopped", "Paused after Stop", "stopped", three), waiting("edit", "Edit one", "busy", three, {}, "Edit follow-up 1"),
    waiting("unconfirmed", "Delivery not confirmed", "unconfirmed", [{ ...step, status: "unconfirmed" }]),
    waiting("choose", "Choose what to join", "busy", texts, {}, "Join follow-ups"), waiting("joining", "A model joins them", "busy", texts, { joins: "never" }, "Join follow-ups", "Join 3"),
    waiting("joined", "Check the joined text", "busy", texts, { joins: oneText }, "Join follow-ups", "Join 3"), waiting("one", "Joined into one", "busy", texts, { joins: oneText }, "Join follow-ups", "Join 3", "Use this text"),
    waiting("not-joined", "Not joined", "busy", texts, { joins: { reason: "No model that joins messages can start now. Haiku 5.5: the weekly limit is used up until Friday, 9:00. Luna 6: Codex is not signed in." } }, "Join follow-ups", "Join 3"),
    waiting("correct", "Correct one on its way", "steering", [{ ...step, status: "steering" }], { busy: true }, "Edit follow-up 1"), waiting("late", "It left during the edit", "busy", [step], { leaves: true }, "Edit follow-up 1"),
  ] },
  { screen: "switch", label: "Another model takes over", scenes: [
    change("", "Choose it while a turn runs", {}), change("waits", "The turn ends first", {}, "Neon"), change("writes", "The briefing is written", { switches: "writes" }, ...now),
    change("starts", "The new model starts", { switches: "starts" }, ...now), change("queued", "A message waits for it", { switches: "writes", waiting: { hold: "busy", items: [step] }, busy: false }, ...now),
    change("line", "The line in the chat", { switches: "done" }, ...now), change("briefing", "The briefing, open", { switches: "done" }, ...now, line + "briefing"),
    change("record", "No briefing, open", { switches: { why: "Its weekly limit is used up until Friday, 9:00." } }, ...now, line + "record by Heldout"),
    change("failed", "It cannot start", { switches: { reason: "Its limit is used up until 18:00." }, waiting: { hold: "busy", items: [step] }, busy: false }, ...now),
  ] },
  { screen: "viewer", label: "Files", scenes: [
    file("", "Changes of the agents"), file("projects", "Changes in several projects", undefined, { answers: { code_files: () => projects } }), file("live", "A change arrives", { path: changed, agent: "w2", view: "diff" }, { live: true }), file("no-changes", "No changes yet", undefined, { empty: true }),
    file("code", "Code", { path: changed, agent: "w2" }), file("lines", "Marked lines", { path: changed, agent: "w2", line: 31, endLine: 38 }), file("long", "4,000 lines", { path: "src/queue/events.ts", line: 2600 }),
    file("wide", "In the whole window", { path: changed, agent: "w2" }, {}, ["Use the whole window"]),
    file("markdown", "Markdown", { path: "docs/queue.md" }), file("html", "HTML", { path: "coverage/index.html" }), file("svg", "SVG", { path: "docs/queue.svg" }), file("image", "Image", { path: "bench/latency.png" }),
    file("audio", "Audio", { path: "sounds/done.wav" }), file("video", "Video", { path: "bench/replay.webm" }), file("pdf", "PDF", { path: "docs/switch-over.pdf" }), file("font", "Font", { path: "fonts/GeistMono.woff2" }),
    file("notebook", "Notebook", { path: "bench/latency.ipynb" }), file("table", "Table", { path: "bench/claims.csv" }), file("json", "JSON", { path: "package.json" }), file("archive", "Archive", { path: "release/queue.tar.gz" }), file("document", "Document", { path: "docs/brief.docx" }),
    file("too-large", "Too large", { path: "dumps/redis.rdb" }), file("binary", "Binary", { path: "dumps/state.bin" }), file("private", "Private", { path: ".env" }), file("removed", "Removed", { path: "src/queue/old.ts" }),
    file("loading", "Loading", { path: changed, agent: "w2", view: "diff" }, { answers: { view_load: never } }), file("error", "Error", { path: changed }, { answers: { view_load: refuse(silent) } }),
    { state: "offer", label: "The Orchestrator offers a file", play: ({ app }) => {
      void app.viewer.open({ path: "docs/queue.md" }).then(() => app.viewer.suggest({ path: "docs/switch-over.pdf" }))
    } },
    { state: "offer-writing", label: "The same while the user writes", options: { writing: true }, play: ({ app }) => void app.viewer.suggest({ path: "docs/switch-over.pdf" }) },
    { state: "link", label: "Open a link?", play: ({ app }) => {
      void app.viewer.open({ path: "docs/queue.md" })
      app.follow("https://example.com/queue")
    } },
  ] },
  { screen: "output", label: "Output of a command", scenes: [
    printout("", "Failed", { code: 1, output: failing }), printout("running", "Running", { status: "running", code: null }, true), printout("empty", "No output", { command: "git diff --quiet" }),
    printout("cut", "Cut off", { output: failing, cut: 184_220, file: "~/.heldout/runs/r1/output/c1.txt" }), printout("stopped", "Stopped", { command: "pnpm bench --workers 512", status: "stopped", code: null, output: "Starting 512 workers\nclaimed 1000 jobs\n" }),
  ] },
]
