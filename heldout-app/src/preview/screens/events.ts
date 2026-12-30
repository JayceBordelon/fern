// What the agents of the preview did in the last two days, and what went wrong.
import type { Failure, LedgerBody, LedgerRow } from "@app/bridge/data"
import type { LocalResult } from "@app/bridge/bridge"

const hour = 3_600_000
const who = {
  lead: { harness: "claude", model: "claude-opus-5-6", agent_id: "lead" }, schema: { harness: "codex", model: "gpt-6.3-astra", agent_id: "w1" },
  claim: { harness: "codex", model: "gpt-6-luna", agent_id: "w2" }, retries: { harness: "claude", model: "claude-sonnet-5-6", agent_id: "w3" },
}
type Who = keyof typeof who
type Line = readonly [who: Who, kind: string, tool?: string, status?: string]

const turn = (agent: Who, tools: readonly string[], failing = -1): Line[] => [
  [agent, "turn.started"], ...tools.flatMap((tool, i): Line[] => [[agent, "tool.started", tool], [agent, "tool.finished", tool, i === failing ? "failed" : "succeeded"]]), [agent, "turn.completed"],
]
const yesterday: Line[] = [["lead", "session.opened"], ["lead", "session.bound"], ...turn("lead", ["Read", "Grep", "Read"]), ["lead", "message.sent"], ...turn("schema", ["exec_command", "apply_patch", "exec_command"], 2)]
const today: Line[] = [
  ["lead", "session.opened"], ["lead", "session.bound"], ...turn("lead", ["Read", "Grep", "mcp__heldout__task_queue"]), ["schema", "message.received"], ...turn("schema", ["exec_command", "apply_patch", "exec_command"]), ["schema", "agent_end", "", "succeeded"],
  ["claim", "message.received"], ["retries", "message.received"], ...turn("claim", ["exec_command", "exec_command", "apply_patch"], 1), ["lead", "approval.requested", "Bash"], ["lead", "approval.resolved", "Bash", "succeeded"],
  ...turn("retries", ["Read", "Edit", "Bash"]), ["lead", "message.sent"], ["retries", "turn.failed", "", "failed"], ["retries", "turn.retrying"], ...turn("retries", ["Bash"]), ...turn("claim", ["exec_command", "exec_command"]), ["claim", "agent_end", "", "succeeded"],
]

const rows = (lines: readonly Line[], from: number): LedgerRow[] => lines.map(([agent, kind, tool, status], i) => ({
  ...who[agent], kind, ts_ms: from + i * 9100 + (i % 3) * 1900, ...(tool ? { tool } : {}), ...(status ? { status } : {}),
}))

export class Events {
  private rows: LedgerRow[]

  constructor(empty: boolean) {
    this.rows = empty ? [] : [...rows(yesterday, Date.now() - 27 * hour), ...rows(today, Date.now() - hour / 2)].map((row, i) => Object.assign(row, { seq: i + 1 }))
  }

  private find(query: string) {
    const words = query.toLowerCase().split(" ").filter(Boolean)
    return this.rows.filter(({ kind, tool, status, harness, model, agent_id: agent }) => {
      const text = [kind, tool, status, harness, model, agent].join(" ").toLowerCase()
      return words.every((word) => text.includes(word))
    })
  }

  answer(body: LedgerBody): LocalResult {
    switch (body.op) {
      case "search": return { items: this.find(body.query).filter(({ seq = 0 }) => seq > body.after).slice(0, body.limit) }
      case "export": return { count: this.find(body.query).length }
      case "delete":
        this.rows = []
        return null
    }
  }
}

export const failures = (): Failure[] => [
  { at: Date.now() - 5 * hour, harness: "codex", stage: "stream", code: "unexpected_eof", count: 3 },
  { at: Date.now() - 31 * hour, harness: "claude", stage: "launch", code: "timeout", count: 1 },
]
export const mistakes = { agents: { "gpt-6-luna": 4, "claude-sonnet-5-6": 2, "gpt-6.3-astra": 1 }, briefs: { "claude-opus-5-6": 1 } }
