// A chat that waits for an answer.
import { Job } from "../job"
import type { Playback } from "../playback"
import { Crew } from "./crew"

const request = "Some customers exist twice because they signed up again with the same email. Merge them without losing an invoice, and make sure it cannot happen again."

const split = `2,140 customers exist twice. Invoices, cards and API keys all point to a customer, so a merge has to move them together. I split the job into three tasks. One of them changes the sign-up, so that no new pairs appear.`

// What the Orchestrator says to an answer, what Merge does then, and what comes of it.
const answers = new Map([
  ["Leave them alone", {
    says: "**Merge** leaves these 38 pairs alone and writes them to the log. I added that to its checks.",
    step: "Merging 2,102 pairs", result: "2,102 of 2,140 pairs are merged",
    end: "38 pairs stay as they are. Their IDs are in the log for support.", evidence: "38 of 38 pairs are unchanged and in the log.",
  }],
  ["Merge and keep both tax IDs", {
    says: "**Merge** includes them, and each invoice keeps the tax ID it was sent with. I added that to its checks.",
    step: "Merging 2,140 pairs", result: "Every customer exists once now",
    end: "38 pairs are merged. Each invoice keeps the tax ID it was sent with.", evidence: "412 of 412 invoices of these pairs kept it.",
  }],
])
const own = {
  says: "I passed your answer to **Merge** and added it to its checks.",
  step: "Merging the pairs", result: "The pairs are merged",
  end: "38 pairs follow your answer.", evidence: "38 of 38 pairs follow it.",
}

export function customers(playback: Playback) {
  const job = new Job("question", { title: "Merge duplicate customers", project: "payments-api" }, playback, 30)
  let answer = own
  const crew = new Crew(job, [
    {
      key: "pairs", title: "Pair search",
      steps: [{ says: "Reading schema.sql", takes: 0.8 }, { says: "Writing duplicates.ts", takes: 1.6 }, { says: "Running 4 tests", takes: 1 }],
      checks: [
        { run: "node checks/same-email.mjs", evidence: "2,140 of 2,140 pairs share one." },
        { run: "node checks/one-pair.mjs", evidence: "4,280 customers, none twice." },
      ],
      accepted: "**Pair search** is accepted, both checks pass.",
    },
    {
      key: "signup", title: "Sign-up",
      steps: [{ says: "Reading create.ts", takes: 0.7 }, { says: "Editing create.ts", takes: 1.8 }, { says: "Running all tests", takes: 2 }],
      checks: [
        { run: "node checks/sign-up-twice.mjs", evidence: "1 customer after 5 sign-ups." },
        { run: "node checks/sign-up-race.mjs --at-once 50", evidence: "50 requests, 1 customer." },
      ],
      accepted: "**Sign-up** is accepted, both checks pass.",
    },
    {
      key: "merge", title: "Merge", after: ["pairs"],
      steps: [{ says: "Searching customer_id", takes: 0.9 }, { says: "Writing merge.ts", takes: 2 }, { says: "Trying a dry run", takes: 1.2 }],
      question: {
        why: "38 of the pairs have different tax IDs. Some of them may be two companies that share an email. A merge cannot be taken back once the next invoice is sent.",
        text: "Should Merge include 38 pairs with different tax IDs?", options: [...answers.keys()],
        answered(text) {
          answer = answers.get(text) ?? own
          return {
            says: answer.says, check: { run: "node checks/tax-ids.mjs", evidence: answer.evidence },
            steps: [{ says: "Editing merge.ts", takes: 2.4 }, { says: "Running 7 tests", takes: 1.6 }, { says: answer.step, takes: 2.6 }],
          }
        },
      },
      checks: [
        { run: "node checks/invoices.mjs", evidence: "18,204 invoices before and after, with the same sum." },
        { run: "node checks/whole.mjs --kills 20", evidence: "20 of 20 pairs are as before." },
        { run: "node checks/links.mjs", evidence: "0 rows in 3 tables." },
      ],
      accepted: "**Merge** is accepted, all 4 checks pass.",
    },
  ], () => `${answer.result}, and no invoice is lost.

- **Merged:** invoices, cards and API keys belong to the older customer.
- **Different tax IDs:** ${answer.end}
- **Sign-up:** a known email leads to the existing customer.

All 8 checks and all 270 tests pass.`)
  job.hear(request, function* () {
    yield 300
    yield* job.call({ kind: "commandExecution", text: "node checks/count-duplicates.mjs" }, 0.7, "2,140 emails belong to two customers.")
    yield* job.call({ kind: "grep", target: "customer_id" }, 0.4, "3 tables point to a customer.")
    yield* job.say(split)
    crew.start()
  })
  playback.seek(() => job.chat.questions.get().length > 0 && crew.accepted("pairs", "signup"))
  playback.jump(9000)
  return job.chat
}
