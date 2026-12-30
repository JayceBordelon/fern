// A chat with twelve agents. Ten of them do the same work for one service each, and two were started by others.
import type { Chat } from "../host"
import type { Job } from "../job"
import { Crew, type Task } from "./crew"

const request = "Move all our services from Node 20 to Node 24. None of them may go down for it."

const split = `We have ten services, and they share no code that depends on the version. So each gets an agent of its own, and they can all work at the same time. A service only goes live once its checks pass.`

interface Service extends Partial<Task> {
  key: string
  title: string
  tests: number
  // Seconds until it listens, on Node 24.
  start: number
  // How much longer than usual its steps take.
  slow?: number
}

const task = ({ key, title, tests, start, slow = 1, ...more }: Service): Task => ({
  key, title, delay: 0.2,
  steps: [
    { says: "Reading package.json", takes: 0.8 * slow }, { says: "Editing package.json", takes: 0.9 * slow }, { says: "Editing Dockerfile", takes: 1.1 * slow },
    { says: `Running ${tests} tests`, takes: 2.2 * slow }, { says: "Starting on Node 24", takes: 1.4 * slow },
  ],
  checks: [
    { run: `node checks/tests.mjs ${key}`, evidence: `${tests} of ${tests} pass, none was changed.` },
    { run: `node checks/start.mjs ${key}`, evidence: `${start} s on average.` },
    {
      run: `node checks/replace.mjs ${key}`, evidence: `${(tests * 120).toLocaleString("en-US")} requests, 0 failed.`,
      // The one that comes back.
      ...(key === "exports" && { failed: "8,880 requests, 312 failed. Downloads of more than 64 MB are cut off." }),
    },
  ],
  // An answer of the user adds a check.
  accepted: `**${title}** is accepted, all ${more.question ? 4 : 3} checks pass.`, ...more,
})

const now = "Move it now", later = "Wait for both banks"
const kept = "Signed with OpenSSL 1.1, and 5 of 5 test servers accept it."
const old = "Keep the announced times", fresh = "Announce the new times"

const list: Service[] = [
  { key: "accounts", title: "Accounts", model: "claude-sonnet-5-6", tests: 214, start: 1.4, slow: 0.6 },
  { key: "billing", title: "Billing", model: "gpt-6.3-astra", tests: 388, start: 2.1, slow: 0.7 },
  { key: "catalog", title: "Catalog", model: "gpt-6-luna", tests: 96, start: 0.9, slow: 0.8 },
  {
    key: "exports", title: "Exports", model: "claude-sonnet-5-6", tests: 74, start: 1.1, slow: 0.9,
    returned: {
      says: "**Exports** goes back, 2 of 3 checks pass. On Node 24, the download of a large file ends too early.", pause: 4,
      steps: [{ says: "Reading zip.js", takes: 2 }, { says: "Editing zip.js", takes: 3 }, { says: "Running 74 tests", takes: 3 }],
    },
  },
  { key: "fraud", title: "Fraud checks", model: "gpt-6.3-astra", tests: 301, start: 2.4, slow: 3.4 },
  { key: "gateway", title: "Gateway", tests: 188, start: 0.8, slow: 1.5, starts: { key: "tokens", steps: [{ says: "Running 188 tests", takes: 3 }] } },
  { key: "health", title: "Health", model: "gpt-6-luna", tests: 41, start: 0.4, after: ["gateway"] },
  { key: "images", title: "Image resizer", model: "gemini-4-neon", tests: 63, start: 1.9, slow: 1.3, starts: { key: "native", steps: [{ says: "Running 63 tests", takes: 3 }] } },
]

const helpers: Task[] = [
  {
    key: "native", title: "Native build", model: "gemini-4-neon", parent: "images", delay: 0.2, checks: [], accepted: "",
    steps: [{ says: "Trying sharp 0.33", takes: 4 }, { says: "Editing package.json", takes: 3 }, { says: "Comparing 200 pictures", takes: 5 }],
  },
  {
    key: "tokens", title: "Token test", model: "claude-sonnet-5-6", parent: "gateway", delay: 0.2, checks: [], accepted: "",
    steps: [{ says: "Writing the test", takes: 5 }, { says: "Running the test", takes: 5 }],
  },
]

function play(job: Job) {
  let answer = "", times = ""
  const delivery = task({
    key: "delivery", title: "Delivery", tests: 152, start: 1.6, slow: 2.2,
    question: {
      why: "Node 24 knows that Paraguay no longer changes its clocks. For 14 planned deliveries there, the time that customers were told is an hour off now.",
      text: "Should Delivery keep the announced time of 14 deliveries in Paraguay?", options: [old, fresh],
      answered(text) {
        times = text
        return {
          says: "I passed your answer to **Delivery** and added it to its checks.", steps: [{ says: "Editing times.ts", takes: 2 }, { says: "Running 152 tests", takes: 3 }],
          check: { run: "node checks/times.mjs", evidence: text === fresh ? "14 of 14 customers get the new time." : "14 of 14 customers see the time they were told." },
        }
      },
    },
  })
  const ledger = task({
    key: "ledger", title: "Ledger reconciliation worker", tests: 129, start: 2.8, slow: 1.1,
    question: {
      why: "It signs payment files with OpenSSL 1.1, and Node 24 only comes with OpenSSL 3. All five banks announced that they accept both, but two have not confirmed our test files yet. They could refuse a transfer.",
      text: "Should Ledger reconciliation worker move to Node 24 before two banks confirm its signature?", options: [now, later],
      answered(text) {
        answer = text
        return {
          says: "I passed your answer to **Ledger reconciliation worker** and added it to its checks.", steps: [{ says: "Running 129 tests", takes: 3 }],
          check: { run: "node checks/signature.mjs", evidence: text === later ? kept : "5 of 5 test servers accept it." },
        }
      },
    },
  })
  const crew = new Crew(job, [...list.map(task), ledger, delivery, ...helpers], () => `${answer === now ? "All ten" : "Nine of ten"} services run on Node 24, and none of them went down.

- **Exports:** large downloads were cut off on Node 24. That is fixed.
- **Image resizer:** needs sharp 0.34.2. All pictures are the same as before.
- **Delivery:** ${times === fresh ? "14 customers in Paraguay get the new time." : "14 deliveries in Paraguay keep the announced time."}
- **Ledger reconciliation worker:** ${answer === later ? "stays on Node 20 until both banks confirm. Its change is ready." : "signs with OpenSSL 3, and all five banks accept it."}

All 32 checks and all 1,646 tests pass.`)
  job.hear(request, function* () {
    yield 300
    yield* job.call({ kind: "grep", target: "\"node\": \"20" }, 0.4, "10 services use Node 20.")
    yield* job.say(split)
    crew.start()
  })
  return { more: 25_000 }
}

export const services: Chat = { id: "many", project: "platform", request, play }
