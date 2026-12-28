// A chat whose job is finished.
import { change } from "../change"
import { Job } from "../job"
import type { Playback } from "../playback"
import { passed, practice, project, suite, words } from "./basis"
import { Crew } from "./crew"

const request = "Add rate limits per API key. 100 requests a minute by default, and we want to change it for single keys."

const split = `Every request already goes through one place that knows its key, so the limit fits there. Three tasks:

1. **Limiter** counts requests and stops those over the limit.
2. **Key settings** stores a limit for each key.
3. **API docs** explains it to customers.`

const limiter = change("A", "src/api/limit.ts", `
+import { redis } from "../redis"
+import type { ApiKey } from "../keys/types"
+
+const now = () => Math.floor(Date.now() / 1000)
+
+// How many seconds this key has to wait. 0 lets the request pass, also when Redis is down.
+export async function waitFor({ id, perMinute }: ApiKey) {
+  const name = \`limit:\${id}:\${Math.floor(now() / 60)}\`
+  try {
+    const [count] = await redis.multi().incr(name).expire(name, 120).exec()
+    return count > perMinute ? 60 - (now() % 60) : 0
+  } catch {
+    return 0
+  }
+}
`)

const server = change("M", "src/api/server.ts", `
@@ 1
 import { authenticate } from "./authenticate"
+import { waitFor } from "./limit"
 import { api } from "./router"
@@ 18
 api.use(async (request, next) => {
   const key = await authenticate(request)
+  const wait = await waitFor(key)
+  if (wait > 0)
+    return new Response("Too many requests", { status: 429, headers: { "Retry-After": String(wait) } })
   return next({ ...request, key })
 })
`)

const column = change("A", "db/migrations/0041_key_limit.sql", `
+ALTER TABLE api_keys
+  ADD COLUMN per_minute int NOT NULL DEFAULT 100 CHECK (per_minute > 0)
`)

const settings = change("M", "src/keys/update.ts", `
@@ 4
 const schema = z.object({
   name: z.string().min(1).max(80),
   expires: z.date().optional(),
+  perMinute: z.number().int().min(1).max(10_000).default(100),
 })
@@ 15
-export async function updateKey(id: string, { name, expires }: KeyInput) {
-  await sql\`UPDATE api_keys SET name = \${name}, expires = \${expires} WHERE id = \${id}\`
+export async function updateKey(id: string, { name, expires, perMinute }: KeyInput) {
+  await sql\`
+    UPDATE api_keys SET name = \${name}, expires = \${expires}, per_minute = \${perMinute}
+    WHERE id = \${id}\`
 }
`)

const docs = change("A", "docs/api/limits.md", `
+# Rate limits
+
+Each API key can send 100 requests a minute. Write to support if you need more.
+
+Over the limit, the API answers with status 429. The header \`Retry-After\` says how many seconds to wait.
`)

export function limits(playback: Playback) {
  const job = new Job("finished", { title: "Rate limits per API key", project: "payments-api" }, playback, 30)
  const crew = new Crew(job, [
    {
      key: "limiter", title: "Limiter", model: "Opus 5.6",
      brief: "Count requests per API key and minute. Answer 429 with Retry-After over the limit of the key.",
      steps: [
        { says: "Reading server.ts", kind: "read", on: "src/api/server.ts", takes: 0.6, output: "Every request passes authenticate()." },
        { says: "Writing limit.ts", kind: "edit", on: "src/api/limit.ts", takes: 1.8, change: limiter },
        { says: "Editing server.ts", kind: "edit", on: "src/api/server.ts", takes: 1, change: server },
        { says: "Running 5 tests", kind: "commandExecution", on: "pnpm test limit", takes: 1, output: passed(["lets 100 requests pass", "stops request 101", "says how long to wait", "starts again with the next minute", "lets requests pass without Redis"], "388 ms") },
      ],
      result: "Request 101 of a minute gets status 429.",
      checks: [
        { id: "limit", pass: "Request 101 of a minute gets status 429.", basis: words("100 requests a minute by default"), check: "Send 300 requests from 20 clients at once.", run: "node checks/limit.mjs --clients 20", evidence: "100 passed, 200 got status 429." },
        { id: "others", pass: "One key never slows another one.", basis: words("per API key"), check: "Use up one key and send with a second one.", run: "node checks/two-keys.mjs", evidence: "100 of 100 requests of the second key passed." },
        { id: "redis", pass: "Requests pass while Redis is down.", basis: practice, check: "Stop Redis under load.", run: "node checks/no-redis.mjs", evidence: "5,000 of 5,000 passed." },
        { id: "cost", pass: "A request takes at most 2 ms longer.", basis: practice, check: "Measure 10,000 requests with and without it.", run: "node checks/latency.mjs", evidence: "0.6 ms longer at p95." },
      ],
      accepted: "**Limiter** is accepted, all 4 checks pass.",
    },
    {
      key: "settings", title: "Key settings", model: "Sol 6.2",
      brief: "Store a limit for each API key, 100 by default. Support changes it where it changes the name of a key.",
      steps: [
        { says: "Reading update.ts", kind: "read", on: "src/keys/update.ts", takes: 0.6, output: "updateKey() stores name and expiry." },
        { says: "Writing the migration", kind: "edit", on: "db/migrations/0041_key_limit.sql", takes: 0.7, change: column },
        { says: "Editing update.ts", kind: "edit", on: "src/keys/update.ts", takes: 1.6, change: settings },
        { says: "Running all tests", kind: "commandExecution", on: "pnpm test", takes: 1.4, output: suite("test", 271, "18.9 s") },
      ],
      result: "Every key has a limit that support can change.",
      checks: [
        { id: "default", pass: "Every existing key gets 100.", basis: words("100 requests a minute by default"), check: "Migrate a copy of production.", run: "node checks/default-limit.mjs", evidence: "1,872 of 1,872 keys have 100." },
        { id: "change", pass: "A new limit holds from the next request on.", basis: words("change it for single keys"), check: "Change it to 5 and send 6 requests.", run: "node checks/change-limit.mjs", evidence: "Request 6 got status 429." },
        { id: "range", pass: "A limit below 1 is refused.", basis: practice, check: "Try 0, -1 and text.", run: "node checks/limit-range.mjs", evidence: "3 of 3 are refused." },
      ],
      accepted: "**Key settings** is accepted, all 3 checks pass.",
    },
    {
      key: "docs", title: "API docs", model: "Haiku 5.5", after: ["limiter"],
      brief: "Explain the limit to customers in docs/api. Say what happens over the limit.",
      steps: [
        { says: "Reading docs/api", kind: "read", on: "docs/api/errors.md", takes: 0.5, output: "Each page is short and names the status." },
        { says: "Writing limits.md", kind: "edit", on: "docs/api/limits.md", takes: 1.2, change: docs },
      ],
      result: "The limit has a page of its own.",
      checks: [
        { id: "true", pass: "The page says what the API does.", basis: project("src/api/limit.ts"), check: "Compare numbers, status and header with the code.", run: "node checks/docs-limits.mjs", evidence: "3 of 3 are equal." },
        { id: "links", pass: "Every link works.", basis: practice, check: "Open all links in docs/api.", run: "node checks/links.mjs docs/api", evidence: "18 of 18 work." },
      ],
      accepted: "**API docs** is accepted, both checks pass.",
    },
  ], () => `Every API key now has a limit of 100 requests a minute, and support can change it for each key.

- **Over the limit:** the API answers with status 429 and says in \`Retry-After\` how long to wait.
- **Change a key:** in the settings of the key, or with \`pnpm keys limit <key> 500\`.
- **Redis is down:** requests pass, so it never stops a payment.

All 9 checks and all 271 tests pass.`)
  job.hear(request, function* () {
    yield 300
    yield* job.call({ kind: "read", target: "src/api/server.ts" }, 0.4)
    yield* job.call({ kind: "grep", target: "authenticate(" }, 0.3, "1 call, for every request.")
    yield* job.say(split)
    crew.start()
  })
  playback.seek(() => !!job.chat.outcome.get())
  job.chat.head.patch({ ended: "Yesterday" })
  return job.chat
}
