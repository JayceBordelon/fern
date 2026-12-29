// A chat whose job is finished. One of its agents only came up later.
import { Job } from "../job"
import type { Playback } from "../playback"
import { Crew } from "./crew"

const request = "Add rate limits per API key. 100 requests a minute by default, and we want to change it for single keys."

const split = `Every request already goes through one place that knows its key, so the limit fits there. The limit itself and a setting for each key can be written at the same time. The page for customers comes after them, because it names status and headers.`

const done = `Every API key now has a limit of 100 requests a minute, and support can change it for each key.

- **Over the limit:** the API answers with status 429 and says in \`Retry-After\` how long to wait.
- **Change a key:** in the settings of the key, or with \`pnpm keys limit <key> 500\`.
- **Redis is down:** requests pass, so it never stops a payment.

All 9 checks and all 271 tests pass.`

export function limits(playback: Playback) {
  const job = new Job("finished", { title: "Rate limits per API key", project: "payments-api" }, playback, 30)
  const crew = new Crew(job, [
    {
      key: "limiter", title: "Limiter",
      steps: [{ says: "Reading server.ts", takes: 0.6 }, { says: "Writing limit.ts", takes: 1.8 }, { says: "Editing server.ts", takes: 1 }, { says: "Running 5 tests", takes: 1 }],
      checks: [
        { run: "node checks/limit.mjs --clients 20", evidence: "100 passed, 200 got status 429." },
        { run: "node checks/two-keys.mjs", evidence: "100 of 100 requests of the second key passed." },
        { run: "node checks/no-redis.mjs", evidence: "5,000 of 5,000 passed." },
        { run: "node checks/latency.mjs", evidence: "0.6 ms longer at p95." },
      ],
      accepted: "**Limiter** is accepted, all 4 checks pass.",
    },
    {
      key: "settings", title: "Key settings",
      steps: [{ says: "Reading update.ts", takes: 0.6 }, { says: "Writing the migration", takes: 0.7 }, { says: "Editing update.ts", takes: 1.6 }, { says: "Running all tests", takes: 1.4 }],
      checks: [
        { run: "node checks/default-limit.mjs", evidence: "1,872 of 1,872 keys have 100." },
        { run: "node checks/change-limit.mjs", evidence: "Request 6 got status 429." },
        { run: "node checks/limit-range.mjs", evidence: "3 of 3 are refused." },
      ],
      accepted: "**Key settings** is accepted, all 3 checks pass. Status and headers are settled now, so I start the page for customers.",
    },
    {
      key: "docs", title: "API docs", after: ["limiter", "settings"], later: true,
      steps: [{ says: "Reading docs/api", takes: 0.5 }, { says: "Writing limits.md", takes: 1.2 }],
      checks: [
        { run: "node checks/docs-limits.mjs", evidence: "3 of 3 are equal." },
        { run: "node checks/links.mjs docs/api", evidence: "18 of 18 work." },
      ],
      accepted: "",
    },
  ], () => done)
  job.hear(request, function* () {
    yield 300
    yield* job.call({ kind: "read", target: "src/api/server.ts" }, 0.4)
    yield* job.call({ kind: "grep", target: "authenticate(" }, 0.3, "1 call, for every request.")
    yield* job.say(split)
    crew.start()
  })
  playback.seek(() => job.chat.head.get().state === "finished")
  job.chat.head.patch({ ended: "Yesterday" })
  return job.chat
}
