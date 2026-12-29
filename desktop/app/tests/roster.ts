// Rows and messages as the daemon sends them.
import type { AgentMessage, AgentRow, RosterRow, TaskRow } from "../src/bridge/data"

export const run = "r7"
export const task = (n: number, more: Partial<TaskRow> = {}): RosterRow => ({
  task: { run_id: run, task_id: "t" + n, position: n, title: "Task " + n, state: "in_progress", claimed_by: "w" + n, created_by: "lead", ...more },
})
export const agent = (n: number, more: Partial<AgentRow> = {}): RosterRow => ({
  agent: { run_id: run, agent_id: "w" + n, task_id: "t" + n, role: "implementer", model: "claude-sonnet-5-6", ...more },
})
export const event = (agent_id: string, kind: string, more: Partial<NonNullable<RosterRow["event"]>> = {}): RosterRow => ({
  event: { run_id: run, agent_id, kind, ...more },
})
export const mail = (seq: number, from: string, to: string, kind: string, text = "", more: Partial<AgentMessage> = {}): AgentMessage => ({
  seq, run, from, to, kind, text, re: null, ts_ms: 1797886900000 + seq, ...more,
})
