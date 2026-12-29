// What the window says about an agent, a chat and their time. Every state has one name.
import type { AgentState } from "../state/agents"
import type { Head } from "../state/chat"

export const agentWords: Record<AgentState, string> = {
  queued: "Queued", working: "Working", asks: "Needs you", returned: "Sent back", failed: "Failed", finished: "Finished",
}

export const chatWords: Record<Head["state"], string> = { asks: "Needs you", failed: "Failed", working: "Working", finished: "Finished", "": "" }

// Short enough for a glance, and it changes once a minute.
export function span(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000)), minutes = Math.floor(seconds / 60), hours = Math.floor(minutes / 60)
  if (minutes < 1) return seconds + "s"
  return hours < 1 ? minutes + "m" : hours + "h " + (minutes % 60) + "m"
}

export const count = (n: number, one: string, more = one + "s") => n.toLocaleString("en-US") + " " + (n === 1 ? one : more)
