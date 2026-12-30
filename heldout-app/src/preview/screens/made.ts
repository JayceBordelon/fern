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
  // How far a change to another model goes, or what comes of it. Without this, each step takes a moment.
  switches?: "writes" | "starts" | "done" | { why: string } | { reason: string }
  // The first one leaves at the moment in which the user edits it.
  leaves?: boolean
  // Somebody else changes the note that the user edits.
  raced?: boolean
  // What the daemon says instead of the earlier chats.
  chats?: () => Promise<never>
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

const briefing = `## What the user wants

Move the job queue from Redis to Postgres without losing a job. In their words: "No downtime, and I want to be able to switch back within a minute."

## State of the work

- The new queue is merged into \`queue-postgres\`, with 258 tests.
- The switch-over plan is written, but nobody has tried the way back.

## Tasks

- t1 is done: claims with \`SKIP LOCKED\`.
- t2 runs on w2: the load test with 64 workers. Compare its p99 with \`bench/latency.png\`.

## Next steps

1. Wait for the load test.
2. Try the way back on staging.

## Traps

The test "two workers never get the same job" hangs if the pool has fewer than two connections.`
const record = `## What the user wrote, oldest first

> Move the job queue from Redis to Postgres. No downtime, and I want to be able to switch back within a minute.

> Go on.

## The last replies of Opus 5.6

> The new queue is merged. The load test runs now.

## Tasks

- t1 · Claims with SKIP LOCKED · Opus 5.6 · done · w1: Merged, 258 tests pass.
- t2 · Load test with 64 workers · Sonnet 5.6 · in progress · w2

## Open questions of agents

- w2 (#41, passed on to the user): May the load test run on staging tonight?`

// The first answer is there at once, and every later one takes a moment.
function slowly<T>(find: (harness: Harness) => T) {
  const asked = new Set<Harness>()
  return ({ harness }: { harness: Harness }) => {
    const later = asked.has(harness) ? 1200 : 0
    asked.add(harness)
    return new Promise<T>((done) => setTimeout(() => done(find(harness)), later))
  }
}

export const prepare = ({ answers, signedOut, first = false, waiting, joins, switches, leaves = false, raced = false, chats, empty = false, busy = false, writing = false, lid = true, trouble, live = false }: Options = {}) => (host: Host): Partial<AppOptions> => {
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
  if (first || empty) host.earlier = []
  if (chats) {
    const handle = host.handle.bind(host)
    host.handle = (body) => (body.op === "chats" ? chats() : handle(body))
  }
  if (!empty) host["grants"] = ["pnpm install", "git push origin queue-postgres"].map((text) => ({ text, scope: "Until you start over." }))
  if (writing) host["draft"] = "Also run the load test"
  if (waiting) Object.assign(host, { items: [...waiting.items], hold: waiting.hold })
  host.writes = (texts) => {
    if (!joins) host.later(2500, () => host.wrote({ model: "claude-haiku-5-5", text: texts.join(" ") }))
    else if (joins !== "never") host.wrote(joins)
  }
  host["closed"] = { "gpt-6-luna": "quota used up until 18:00" }
  host.briefs = () => {
    if (!switches) host.later(4000, () => host.briefed({ text: briefing }))
    else if (typeof switches === "object" && "why" in switches) host.briefed({ text: record, why: switches.why })
    else if (switches !== "writes") host.briefed({ text: briefing })
  }
  host.starts = () => {
    if (!switches) host.later(1500, () => host.started())
    else if (switches !== "starts") host.started(typeof switches === "object" && "reason" in switches ? switches : {})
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
