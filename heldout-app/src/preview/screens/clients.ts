// The model clients of the preview with their plans and their MCP servers.
import type { ClientStatus, Connections, Harness } from "@app/bridge/data"

const minute = 60_000, hour = 60 * minute, who = "ada@example.com"
type All<T> = Record<Harness, T>

const signedIn = (): All<ClientStatus> => ({
  claude: { signIn: { state: "signed-in", who, plan: "Max" }, limits: [{ window: "5h", used: 38, resetsAt: Date.now() + 2 * hour }, { window: "week", used: 61, resetsAt: Date.now() + 70 * hour }] },
  codex: { signIn: { state: "signed-in", who, plan: "Pro" }, limits: [{ window: "5h", used: 12, resetsAt: Date.now() + 4 * hour }, { window: "week", used: 27, resetsAt: Date.now() + 101 * hour }] },
  agy: { signIn: { state: "signed-in", who }, limits: [
    { pool: "Gemini", window: "5h", used: 7, resetsAt: Date.now() + 3 * hour }, { pool: "Gemini", window: "week", used: 19, resetsAt: Date.now() + 88 * hour },
    { pool: "Claude/GPT", window: "5h", used: 0, resetsAt: null }, { pool: "Claude/GPT", window: "week", used: 44, resetsAt: Date.now() + 88 * hour },
  ] },
})

export type Trouble = "signed-out" | "missing" | "failed" | "used-up"

const changed: Record<Trouble, Partial<All<Partial<ClientStatus>>>> = {
  "signed-out": { codex: { signIn: { state: "signed-out" } } },
  missing: { agy: { signIn: { state: "missing" } } },
  failed: { codex: { signIn: { state: "failed", reason: "Codex did not answer within 10 seconds." } } },
  "used-up": { claude: { limits: [{ window: "5h", used: 100, resetsAt: Date.now() + hour }, { window: "week", used: 94, resetsAt: Date.now() + 70 * hour }] } },
}

const servers: All<Connections> = {
  claude: { harness: "claude", workers: "none", servers: [
    { name: "claude.ai Linear", status: "connected", tools: Array.from({ length: 23 }, String) }, { name: "plugin:github:github", status: "auth" }, { name: "postgres", status: "failed" }, { name: "sentry", status: "disabled" },
  ] },
  codex: { harness: "codex", workers: "full", servers: [{ name: "node_repl", status: "connected", tools: ["js", "js_reset"] }, { name: "postgres", status: "configured" }] },
  agy: { harness: "agy", workers: "none", servers: [] },
}
const broken: Partial<Record<Trouble, Partial<All<Connections>>>> = {
  failed: { codex: { harness: "codex", state: "timeout" } }, missing: { agy: { harness: "agy", state: "missing" } },
}

export const status = (harness: Harness, trouble?: Trouble): ClientStatus => ({ ...signedIn()[harness], ...(trouble && changed[trouble][harness]) })
export const discover = (harness: Harness, trouble?: Trouble): Connections => (trouble && broken[trouble]?.[harness]) ?? servers[harness]
