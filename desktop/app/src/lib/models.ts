import type { Effort } from "../bridge/data"
import { line } from "./text"

const roles: Record<string, string> = {
  implement: "Coder", implement_hard: "Coder", implementer: "Coder", "implementer-hard": "Coder", explore: "Explorer",
  quick: "Librarian", "quick-lookup": "Librarian", long_horizon: "Planner", "long-horizon": "Planner",
}

export const effortNames: Record<Effort, string> = { low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max" }
export const effortName = (effort: string) => (Object.hasOwn(effortNames, effort) ? effortNames[effort as Effort] : effort)

const clients: Record<string, string> = { codex: "Codex", claude: "Claude Code", agy: "Antigravity" }
export const clientName = (client: string | undefined, otherwise: string) =>
  client && Object.hasOwn(clients, client) ? clients[client]! : otherwise

export function modelName(model: unknown) {
  return line(model, 64)
    .replace(/^(?:agy:)?claude-(\w+)-(\d+)(?:-(\d+))?$/, (_, name, major, minor) => name + " " + major + (minor ? "." + minor : ""))
    .replace(/^gpt-([\d.]+)-(\w+)$/, "$2 $1")
    .replace(/^gemini-(?:\d+-)?/, "")
    .replace(/^./, (first) => first.toUpperCase())
}

export type Family = "opus" | "sonnet" | "haiku" | "fable" | "gpt" | "gemini" | "other"

// Agents share a color when their models share a family.
export function family(model: unknown): Family {
  const id = line(model, 64).toLowerCase().replace(/^agy:/, "")
  const claude = /^(?:claude-)?(opus|sonnet|haiku|fable)\b/.exec(id)
  if (claude) return claude[1] as Family
  if (/^(?:gpt|codex|astra|sol|luna)\b|^o\d/.test(id)) return "gpt"
  if (/^(gemini|neon|carbon|helium|hydrogen|argon)\b/.test(id)) return "gemini"
  return "other"
}

export function roleName(item: { specialist?: unknown; role?: unknown }, previous: string) {
  const key = line(item.specialist || item.role, 48).toLowerCase()
  if (!key) return previous
  return Object.hasOwn(roles, key) ? roles[key]! : key[0]!.toUpperCase() + key.slice(1)
}
