// A chat that waits for an answer.
import { change } from "../change"
import { Job } from "../job"
import type { Playback } from "../playback"
import { passed, practice, project, suite, words } from "./basis"
import { Crew, type Task } from "./crew"

const request = "Some customers exist twice because they signed up again with the same email. Merge them without losing an invoice, and make sure it cannot happen again."

const split = `2,140 customers exist twice. Invoices, cards and API keys all point to a customer, so a merge has to move them together. I split the job into three tasks:

1. **Pair search** finds the pairs.
2. **Merge** moves everything to the older customer.
3. **Sign-up** finds the existing customer instead of adding a second one.`

const duplicates = change("A", "src/customers/duplicates.ts", `
+import { sql } from "../../db/client"
+
+export interface Pair {
+  keep: string
+  merge: string
+}
+
+// The older customer stays. Emails are compared without case and spaces.
+export function duplicates() {
+  return sql<Pair[]>\`
+    SELECT first.id AS keep, next.id AS merge
+    FROM customers first
+    JOIN customers next ON lower(trim(next.email)) = lower(trim(first.email))
+      AND next.created_at > first.created_at
+    WHERE next.merged_into IS NULL\`
+}
`)

const merge = (rule = "") => change("A", "src/customers/merge.ts", `
+import { sql } from "../../db/client"
+import type { Pair } from "./duplicates"
+
+const TABLES = ["invoices", "cards", "api_keys"]
+
+// Everything moves in one transaction, so a merge happens as a whole or not at all.
+export const mergePair = ({ keep, merge }: Pair) => sql.begin(async (tx) => {${rule}
+  for (const table of TABLES)
+    await tx\`UPDATE \${tx(table)} SET customer_id = \${keep} WHERE customer_id = \${merge}\`
+  await tx\`UPDATE customers SET merged_into = \${keep} WHERE id = \${merge}\`
+})
`)

const leaveAlone = `
+  const [{ taxes }] = await tx\`
+    SELECT count(DISTINCT tax_id) AS taxes FROM customers WHERE id IN (\${keep}, \${merge})\`
+  if (taxes > 1) return log.info("different tax IDs", { keep, merge })`
const keepBoth = `
+  // An invoice keeps the tax ID it was sent with.
+  await tx\`
+    UPDATE invoices SET tax_id = customers.tax_id FROM customers
+    WHERE customers.id = customer_id AND customer_id IN (\${keep}, \${merge})\``

const signUp = change("M", "src/customers/create.ts", `
@@ 14
 export async function createCustomer(input: NewCustomer) {
-  const email = input.email
+  const email = input.email.trim().toLowerCase()
   const [customer] = await sql<Customer[]>\`
     INSERT INTO customers \${sql({ ...input, email })}
+    ON CONFLICT (email) DO NOTHING
     RETURNING *\`
-  return customer
+  return customer ?? findByEmail(email)
 }
`)

const answers = {
  "Leave them alone": {
    says: "**Merge** leaves these 38 pairs alone and writes them to the log. I added that to its checks.", end: "38 pairs stay as they are. Their IDs are in the log for support.", rule: leaveAlone,
    pass: "Pairs with different tax IDs stay as they are.", evidence: "38 of 38 pairs are unchanged and in the log.",
  },
  "Merge and keep both tax IDs": {
    says: "**Merge** includes them, and each invoice keeps the tax ID it was sent with. I added that to its checks.", end: "38 pairs are merged. Each invoice keeps the tax ID it was sent with.", rule: keepBoth,
    pass: "Every invoice keeps the tax ID it was sent with.", evidence: "412 of 412 invoices of these pairs kept it.",
  },
}
const own = {
  says: "I passed your answer to **Merge** and added it to its checks.", end: "38 pairs follow your answer.", rule: leaveAlone,
  pass: "Pairs with different tax IDs follow your answer.", evidence: "38 of 38 pairs follow it.",
}

export function customers(playback: Playback) {
  const job = new Job("question", { title: "Merge duplicate customers", project: "payments-api" }, playback, 30)
  let answer = own
  const tasks: Task[] = [
    {
      key: "pairs", title: "Pair search", model: "Sonnet 5.6",
      brief: "Find customers that share an email. Case and spaces do not count. The older customer comes first in each pair.",
      steps: [
        { says: "Reading schema.sql", kind: "read", on: "db/schema.sql", takes: 0.8, output: "customers has email, tax_id and created_at. Nothing makes the email unique." },
        { says: "Writing duplicates.ts", kind: "edit", on: "src/customers/duplicates.ts", takes: 1.6, change: duplicates },
        { says: "Running 4 tests", kind: "commandExecution", on: "pnpm test duplicates", takes: 1, output: passed(["finds two customers with the same email", "ignores case and spaces", "puts the older customer first", "leaves out merged customers"], "318 ms") },
      ],
      result: "duplicates() returns 2,140 pairs.",
      checks: [
        { id: "same", pass: "Both customers of a pair share an email.", basis: words("with the same email"), check: "Compare the emails of all pairs.", run: "node checks/same-email.mjs", evidence: "2,140 of 2,140 pairs share one." },
        { id: "once", pass: "No customer is in two pairs.", basis: practice, check: "Count the IDs in all pairs.", run: "node checks/one-pair.mjs", evidence: "4,280 customers, none twice." },
      ],
      accepted: "**Pair search** is accepted, both checks pass.",
    },
    {
      key: "signup", title: "Sign-up", model: "Sol 6.2",
      brief: "Return the existing customer when somebody signs up with a known email. Case and spaces do not count.",
      steps: [
        { says: "Reading create.ts", kind: "read", on: "src/customers/create.ts", takes: 0.7, output: "createCustomer() inserts the email as it was typed." },
        { says: "Editing create.ts", kind: "edit", on: "src/customers/create.ts", takes: 1.8, change: signUp },
        { says: "Running all tests", kind: "commandExecution", on: "pnpm test", takes: 2, output: suite("test", 263, "18.2 s") },
      ],
      result: "Sign-up finds the existing customer.",
      checks: [
        { id: "known", pass: "A known email leads to the existing customer.", basis: words("make sure it cannot happen again"), check: "Sign up twice with other case and spaces.", run: "node checks/sign-up-twice.mjs", evidence: "1 customer after 5 sign-ups." },
        { id: "race", pass: "Two sign-ups at the same moment give one customer.", basis: practice, check: "Send 50 at once.", run: "node checks/sign-up-race.mjs --at-once 50", evidence: "50 requests, 1 customer." },
      ],
      accepted: "**Sign-up** is accepted, both checks pass.",
    },
    {
      key: "merge", title: "Merge", model: "Opus 5.6", after: ["pairs"],
      brief: "Merge each pair into the older customer. Invoices, cards and API keys move with it, all of them or none.",
      steps: [
        { says: "Searching customer_id", kind: "grep", on: "customer_id", takes: 0.9, output: "invoices, cards and api_keys point to a customer." },
        { says: "Writing merge.ts", kind: "edit", on: "src/customers/merge.ts", takes: 2, change: merge() },
        { says: "Trying a dry run", kind: "commandExecution", on: "pnpm merge --dry-run", takes: 1.2, output: "2,140 pairs\n2,102 with one tax ID\n38 with different tax IDs\n0 merged, this was a dry run" },
      ],
      question: {
        text: "38 pairs have different tax IDs. Merge them too?", short: "Merge 38 more pairs?",
        why: "Some of them may be two companies that share an email. A merge cannot be taken back once the next invoice is sent.",
        options: Object.keys(answers),
        answered(text) {
          answer = answers[text as keyof typeof answers] ?? own
          return {
            says: answer.says,
            steps: [
              { says: "Editing merge.ts", kind: "edit", on: "src/customers/merge.ts", takes: 2.4, change: merge(answer.rule) },
              { says: "Running 7 tests", kind: "commandExecution", on: "pnpm test merge", takes: 1.6, output: suite("test/merge.test.ts", 7, "904 ms") },
              { says: "Merging 2,140 pairs", kind: "commandExecution", on: "pnpm merge", takes: 2.6, output: "500 of 2,140\n1,000 of 2,140\n1,500 of 2,140\n2,140 of 2,140\nDone in 52 s" },
            ],
            check: { id: "tax", pass: answer.pass, evidence: answer.evidence, basis: { kind: "answer", text }, check: "Compare these 38 pairs before and after.", run: "node checks/tax-ids.mjs" },
          }
        },
      },
      result: "Every pair is handled, and nothing points to a merged customer.",
      checks: [
        { id: "invoices", pass: "No invoice is lost.", basis: words("without losing an invoice"), check: "Count invoices and their sum before and after.", run: "node checks/invoices.mjs", evidence: "18,204 invoices before and after, with the same sum." },
        { id: "whole", pass: "A merge that stops halfway changes nothing.", basis: practice, check: "Kill it at a random point, 20 times.", run: "node checks/whole.mjs --kills 20", evidence: "20 of 20 pairs are as before." },
        { id: "links", pass: "Nothing points to a merged customer.", basis: project("db/schema.sql"), check: "Look for their IDs in every table.", run: "node checks/links.mjs", evidence: "0 rows in 3 tables." },
      ],
      accepted: "**Merge** is accepted, all 4 checks pass.",
    },
  ]
  const crew = new Crew(job, tasks, () => `Every customer exists once now, and no invoice is lost.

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
  playback.seek(() => !!job.chat.question.get() && crew.accepted("pairs", "signup"))
  playback.jump(9000)
  return job.chat
}
