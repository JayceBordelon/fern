// What the shell and the daemon say to the screens of the preview. All of it is made up.
import { BridgeError } from "@app/bridge/bridge"
import type { DockIcon, FollowUp, Harness } from "@app/bridge/data"
import { Store } from "@app/state/store"
import type { AppOptions } from "@app/state/app"
import type { Answers, Host } from "../host"
import { MadeAccount } from "./account"
import { discover, status, type Trouble } from "./clients"
import { changes, load } from "./documents"
import { Events, failures, mistakes } from "./events"
import { Notes } from "./notes"

// What is different from usual.
export interface Options {
  answers?: Answers
  // Nobody is signed in. See MadeAccount.
  signedOut?: number | string
  // The first start, without any chat.
  first?: boolean
  // The messages that wait, and why the first one does not leave.
  waiting?: { items: readonly FollowUp[]; hold: string }
  // What the model that joins them answers. Without this, it takes a moment and puts their texts in a row.
  joins?: { model: string; text: string } | { reason: string } | "never"
  // The first one leaves at the moment in which the user edits it.
  leaves?: boolean
  // Somebody else changes the note that the user edits.
  raced?: boolean
  // Nothing was kept, and no agent has changed a file.
  empty?: boolean
  // The Orchestrator is in the middle of a reply.
  busy?: boolean
  // The user writes a message, and there is no room for a file beside it.
  writing?: boolean
  lid?: boolean
  trouble?: Trouble
  // An agent changes the open file once more after a while.
  live?: boolean
}

// An answer that never comes keeps a screen in its loading state.
export const never = () => new Promise<never>(() => {})
export const refuse = (reason: string) => () => Promise.reject(new BridgeError(reason))

// What the app would do outside of its window. The bar of the preview says it.
export const outside = new Store("")
const leads = (what: string) => {
  outside.set(`The app would ${what} now.`)
  return null
}

// The first answer is there at once, and every later one takes a moment.
function slowly<T>(find: (harness: Harness) => T) {
  const asked = new Set<Harness>()
  return ({ harness }: { harness: Harness }) => {
    const later = asked.has(harness) ? 1200 : 0
    asked.add(harness)
    return new Promise<T>((done) => setTimeout(() => done(find(harness)), later))
  }
}

export const prepare = ({ answers, signedOut, first = false, waiting, joins, leaves = false, raced = false, empty = false, busy = false, writing = false, lid = true, trouble, live = false }: Options = {}) => (host: Host): Partial<AppOptions> => {
  const notes = new Notes(empty, raced), events = new Events(empty), account = new MadeAccount(signedOut, () => void leads("open the page of Google in the browser"))
  let awake = "open", results = true, icon: DockIcon = "system", loads = 0
  host.answers = {
    ...account.answers,
    local_data: ({ area, body }) => (area === "memory" ? notes.answer(body) : events.answer(body)),
    awake: ({ mode = awake }) => {
      awake = mode
      return { mode, lid, state: mode === "off" ? "Off. Agents pause while the computer sleeps." : "The computer stays awake while agents work." }
    },
    results: ({ on = results }) => ({ on: (results = on) }),
    dock_icon: ({ mode }) => (icon = mode ?? icon),
    translated: () => false,
    recent_failures: () => (empty ? [] : failures()),
    agent_failures: () => ({ days: 14, agents: {}, briefs: {}, ...(empty ? {} : mistakes) }),
    client_status: slowly((harness) => status(harness, trouble)),
    discover_connections: slowly((harness) => discover(harness, trouble)),
    code_files: ({ author }) => (empty ? [] : changes.filter((group) => !author || group.author === author)),
    view_load: ({ request }) => load(request, live && !loads++),
    view_reveal: () => leads("show the file"),
    open_notes: () => leads("show ~/.heldout/memory in the file manager"),
    open_page: ({ page }) => leads(`open the page ${page} of the website`),
    open_reference: ({ href }) => leads("open " + href),
    download_native: () => leads("open the download page"),
    stop_all: () => leads("stop the daemon and all agents"),
    ...answers,
  }
  if (first) host.earlier = []
  if (!empty) host["grants"] = ["pnpm install", "git push origin queue-postgres"].map((text) => ({ text, scope: "Until you start a new chat." }))
  if (writing) host["draft"] = "Also run the load test"
  if (waiting) Object.assign(host, { items: [...waiting.items], hold: waiting.hold })
  host.writes = (texts) => {
    if (!joins) host.later(2500, () => host.wrote({ model: "claude-haiku-5-5", text: texts.join(" ") }))
    else if (joins !== "never") host.wrote(joins)
  }
  if (leaves) {
    const handle = host.handle.bind(host)
    host.handle = (body) => {
      if (body.op === "edit") {
        for (const item of host.items.splice(0, 1)) host.store({ type: "said", images: 0, ...item })
        host.waiting()
      }
      return handle(body)
    }
  }
  // A turn without a script goes on until somebody stops it.
  if (busy || waiting?.hold === "busy") host.begin({ id: "endless", from: "user", text: "Go on." })
  if (live) host.later(2500, () => host.row("file", { seq: 1, agent_id: "w2", path: "src/queue/claim.ts" }))
  // The window remembers the last file of a chat.
  localStorage.removeItem("heldout.viewer.v1." + host.run)
  return writing ? { narrow: () => true } : {}
}
