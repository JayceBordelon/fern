// What the window says about an agent and about time. Every state has one name.
import type { Step } from "../bridge/data"

// The most urgent one first. The work of one that has reported waits for the check of the Orchestrator.
export const agentStates = ["asks", "failed", "returned", "working", "queued", "reported", "stopped", "finished"] as const
export type AgentState = (typeof agentStates)[number]

export const agentWords: Record<AgentState, string> = {
  asks: "Needs you", failed: "Failed", returned: "Sent back", working: "Working", queued: "Queued", reported: "To check", stopped: "Stopped", finished: "Finished",
}

// How far a step of a plan is.
export const stepWords: Record<Step["status"], string> = { completed: "finished", inProgress: "in progress", pending: "not started" }

// Whoever cannot go on without the user.
export const stuck = (state: AgentState) => state === "asks" || state === "failed"

// Many agents in a few words, as in "2 working", "1 queued" and "7 finished". Those who are stuck also have their names.
export function tally(members: readonly { state: AgentState; title: string }[]) {
  return agentStates.flatMap((state) => {
    const those = members.filter((member) => member.state === state), n = those.length
    if (!n) return []
    return [{ state, n, words: state === "asks" && n > 1 ? "need you" : agentWords[state].toLowerCase(), names: stuck(state) ? those.map(({ title }) => title) : [] }]
  })
}

// When something was, short enough for a glance.
export function when(at: number, now = Date.now()) {
  const minutes = Math.floor(Math.max(0, now - at) / 60000), hours = Math.floor(minutes / 60)
  if (minutes < 1) return "Just now"
  if (hours < 1) return minutes + "m ago"
  if (hours < 24) return hours + "h ago"
  return new Date(at).toLocaleDateString("en-US", { month: "short", day: "numeric" })
}

// How long an agent has been at the same step. That says something only from a minute on.
export function lasting(ms: number) {
  const minutes = Math.floor(ms / 60000), hours = Math.floor(minutes / 60)
  if (minutes < 1) return ""
  return hours < 1 ? minutes + "m" : hours + "h " + (minutes % 60) + "m"
}

export const count = (n: number, one: string, more = one + "s") => n.toLocaleString("en-US") + " " + (n === 1 ? one : more)
