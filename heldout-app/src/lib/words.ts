// What the window says about an agent, a chat and their time. Every state has one name.
import type { Step } from "@app/bridge/data"
import type { Head } from "../state/chat"

// The most urgent one first.
export const agentStates = ["asks", "failed", "returned", "working", "queued", "finished"] as const
export type AgentState = (typeof agentStates)[number]

export const agentWords: Record<AgentState, string> = {
  asks: "Needs you", failed: "Failed", returned: "Sent back", working: "Working", queued: "Queued", finished: "Finished",
}

export const chatWords: Record<Head["state"], string> = { asks: "Needs you", failed: "Failed", working: "Working", finished: "Finished", "": "" }

// How far a step of a plan is.
export const stepWords: Record<Step["status"], string> = { completed: "finished", inProgress: "in progress", pending: "not started" }

// Many agents in a few words, as in "2 working, 1 queued, 7 finished".
export function tally(states: readonly AgentState[]) {
  return agentStates.flatMap((state) => {
    const n = states.filter((other) => other === state).length
    return n ? [n + " " + (state === "asks" && n > 1 ? "need you" : agentWords[state].toLowerCase())] : []
  }).join(", ")
}

// Short enough for a glance, and it changes once a minute.
export function span(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000)), minutes = Math.floor(seconds / 60), hours = Math.floor(minutes / 60)
  if (minutes < 1) return seconds + "s"
  return hours < 1 ? minutes + "m" : hours + "h " + (minutes % 60) + "m"
}

export const count = (n: number, one: string, more = one + "s") => n.toLocaleString("en-US") + " " + (n === 1 ? one : more)
