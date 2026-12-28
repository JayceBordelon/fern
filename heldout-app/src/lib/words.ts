// What the window says about an agent, a chat, their messages and their time. Every state and every message has one name.
import type { AgentRow } from "../state/agents"
import type { Head } from "../state/chat"

export function stateWord({ state, sign }: Pick<AgentRow, "state" | "sign">) {
  switch (sign) {
    case "ask": return "Needs you"
    case "returned": return "Sent back"
    case "grading": return "Submitted"
    case "bad": return "Failed"
    case "ok": return "Finished"
    case "stopped": return "Stopped"
  }
  return state === "queued" ? "Queued" : state === "waiting" ? "Waiting" : "Working"
}

export const chatWords: Record<Head["state"], string> = { asks: "Needs you", failed: "Failed", working: "Working", finished: "Finished", "": "" }

export const letterWords: Record<string, string> = {
  task: "Task", done: "Result", question: "Question", answer: "Answer", returned: "Sent back", note: "Note",
}

// Short enough for a glance, and it changes once a minute.
export function span(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000)), minutes = Math.floor(seconds / 60), hours = Math.floor(minutes / 60)
  if (minutes < 1) return seconds + "s"
  return hours < 1 ? minutes + "m" : hours + "h " + (minutes % 60) + "m"
}

export const dollars = (value: number) => "$" + value.toFixed(2)

export const count = (n: number, one: string, more = one + "s") => n.toLocaleString("en-US") + " " + (n === 1 ? one : more)

export function list(names: readonly string[]) {
  return names.length < 2 ? names.join("") : names.slice(0, -1).join(", ") + " and " + names.at(-1)
}
