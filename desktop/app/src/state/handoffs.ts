// Tool calls that the driver asks another signed-in client to make. Rust keeps and checks each request
// (cli/src/handoff.rs), so an answer from here is only its number and a client.
import type { Connections, HandoffEvent, HandoffTexts, Harness, Server, SessionBody } from "../bridge/data"
import { pageTimers } from "../lib/clock"
import { clientName } from "../lib/models"
import { product } from "../product"
import { settleMs } from "./approvals"
import { Store } from "./store"

const nameOf = (client?: string) => clientName(client, "The other client")

function outcome({ client, server, operation, status, reason, other, tools }: HandoffEvent, texts: HandoffTexts) {
  const name = nameOf(client), call = server + " · " + operation
  const after = other ? " It then started " + other + ", so " + product + " ended its session." : ""
  if (status === "done") return name + " ran " + call + " once with the approved arguments." + after
  if (status === "failed") return name + " tried " + call + " and reported a failure." + after
  if (status !== "not_run") return product + " cannot tell whether " + call + " ran. Check " + server + " before asking for it again."
  switch (reason) {
    case "declined":
      if (typeof texts.declined !== "string") throw new Error("Missing handoff declined prompt.")
      return texts.declined.replace("FERN_CALL", () => call)
    case "busy": return "Too many requests were already waiting, so " + call + " did not run."
    case "unreported": return tools?.length ?
      name + " does not list " + operation + " on " + server + ", so nothing ran. It lists " + tools.join(", ") + "." :
      name + " lists no connected server named " + server + ", so nothing ran. Settings > MCP servers shows the names each client uses."
    case "strayed": return name + " started " + (other || "something else") + " instead, so " + product +
      " ended its session. The approved call did not run. " + product + " cannot undo what had already started."
    case "skipped": return name + " finished without calling " + call + "."
    case "stopped": return "The handoff was stopped before " + call + " ran."
    case "late": return name + " took too long, so " + product + " ended its session before " + call + " ran."
    default: return name + " could not start or finish its session, so " + call + " did not run."
  }
}

// What the driver is told. Every line of the other agent's reply is quoted, so none can pass for the user's
// own words.
export function report(event: HandoffEvent, texts: HandoffTexts) {
  const summary = "Handoff update from " + product + ": " + outcome(event, texts)
  if (!event.reply) return summary
  if (typeof texts.reply !== "string") throw new Error("Missing handoff reply prompt.")
  const quoted = event.reply.split(/\r\n|[\n\r\u2028\u2029]/).map((line) => "> " + line).join("\n")
  return summary + "\n\n" + texts.reply.replace("FERN_CLIENT", () => nameOf(event.client)) + "\n\n" + quoted
}

// How a request reads before anyone answers it.
function question(entry: HandoffEvent, known: Harness[]) {
  const { clients = [], routes = {} } = entry, driver = nameOf(entry.driver), only = clients.length === 1
  const name = only ? nameOf(clients[0]) : "The client you choose"
  return {
    title: "Let " + (only ? name : "another client") + " make this call?",
    why: driver + " says it cannot reach this tool. " + name + " uses its own sign-in, in a new session in this workspace. " +
      clients.map((client) => routes[client]).join(" or ") + ". Native rules may allow actions before " + product + " can stop them.",
    repeat: entry.repeat ? "You declined this same call earlier in this session." : "",
    scope: (known.length ? known.map(nameOf).join(" and ") + " listed this tool earlier. " + product + " checks again before the call." :
      product + " first checks that " + (only ? name : "the client") + " lists this tool. If it does not, nothing runs.") +
      " This allows the exact call above, once. " + product + " ends the session if it starts anything else. You see the reply first and choose whether " +
      driver + " gets it.",
    // Which clients can be allowed. The best one is marked.
    clients: clients.map((client) => ({ client, name: nameOf(client), best: client === (only ? clients[0] : known[0]) })),
  }
}

export interface Card {
  entry: HandoffEvent
  // Set until someone answered. After that the call runs.
  ask: ReturnType<typeof question> | null
  title: string
  // How many more there are.
  waiting: number
  // An answer is on its way.
  locked: boolean
}

// How a handoff ended. It stays here until the user shares it with the driver.
export class HandoffResult {
  readonly state = new Store<"open" | "sending" | "shared">("open")

  constructor(readonly request: number, readonly id: string, readonly text: string) {}
}

type Answer = Omit<Extract<SessionBody, { op: "handoff" }>, "op">

export class Handoffs {
  readonly card = new Store<Card | null>(null)
  private entries = new Map<number, HandoffEvent>()
  private seen = new Map<Harness, Server[]>()
  private settled = -Infinity

  constructor(
    private readonly send: (answer: Answer) => Promise<unknown>,
    private readonly error: (reason: unknown) => void,
    // Shows a result, so that the user sees it before the driver does.
    private readonly deliver: (result: HandoffResult) => void,
    private readonly changed: () => void,
    private readonly now = pageTimers.now,
  ) {}

  texts: HandoffTexts = {}

  // A running handoff ends with its session, so other controls stay off until then.
  get size() {
    return this.entries.size
  }

  receive(event: HandoffEvent) {
    const { request, state, client } = event, known = this.entries.get(request)
    if (state === "ask") this.entries.set(request, event)
    else if (state === "done") {
      this.entries.delete(request)
      this.finish(event)
    } else if (known) this.entries.set(request, { ...known, state, client })
    // A window that opens during a handoff gets the whole call with its state.
    else if (event.operation) this.entries.set(request, event)
    this.show()
  }

  // The connections that a session or a check reported. They word the card and allow nothing.
  observe({ harness, servers }: Connections) {
    if (harness && Array.isArray(servers)) this.seen.set(harness, servers)
  }

  reset() {
    this.entries.clear()
    this.seen.clear()
    this.show()
  }

  private show() {
    const [entry] = this.entries.values(), card = this.card.get(), waiting = this.entries.size - 1
    if (!entry) {
      if (!card) return
      this.card.set(null)
      this.changed()
      return
    }
    if (card?.entry.request === entry.request && card.entry.state === entry.state && card.entry.operation === entry.operation) {
      this.card.patch({ waiting })
      return
    }
    const known = (entry.clients ?? []).filter((client) => this.seen.get(client)?.some(({ name, status, tools }) =>
      name === entry.server && status === "connected" && tools?.includes(entry.operation!)))
    const ask = entry.state === "ask" ? question(entry, known) : null, name = nameOf(entry.client)
    this.settled = this.now() + settleMs
    this.card.set({
      entry, ask, waiting, locked: false,
      title: ask?.title ?? (entry.state === "checking" ? "Checking what " + name + " can reach…" : name + " is making the call…"),
    })
    this.changed()
  }

  // A double click does not count, and neither does a press on a card that just appeared under the pointer.
  accepts(clicks = 0) {
    return clicks <= 1 && this.now() >= this.settled && !this.card.get()?.locked
  }

  // The next event moves the card on, so a failed answer is the only thing to handle here.
  async decide(client: Harness | null) {
    const { entry } = this.card.get()!, { request } = entry
    this.card.patch({ locked: true })
    try {
      await this.send({ request, client, action: client ? "approve" : "decline" })
    } catch (reason) {
      this.error(reason)
      const known = this.entries.get(request) === entry
      if (client && known) this.card.patch({ locked: false })
      // Nothing runs without a yes, so a no holds even when Rust never heard it.
      if (client || !known) return
      this.entries.delete(request)
      this.finish({ ...entry, status: "not_run", reason: "declined" })
      this.show()
    }
  }

  async stop() {
    const { request } = this.card.get()!.entry
    this.card.patch({ locked: true })
    try {
      await this.send({ request, action: "stop" })
    } catch (reason) {
      if (this.card.get()?.entry.request === request) this.card.patch({ locked: false })
      this.error(reason)
    }
  }

  private finish(event: HandoffEvent) {
    this.deliver(new HandoffResult(event.request, event.id ?? crypto.randomUUID(), report(event, this.texts)))
  }
}
