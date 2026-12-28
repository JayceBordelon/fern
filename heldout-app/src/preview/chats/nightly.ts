// A chat in which an agent has failed.
import { change } from "../change"
import { Job } from "../job"
import type { Playback } from "../playback"
import { passed, practice, project, words } from "./basis"
import { Crew } from "./crew"

const request = "The nightly export of all invoices has not finished since Tuesday. Find out why and fix it."

const split = `The export reads all invoices at once, and since Tuesday there are more than its server can hold. Two tasks:

1. **Load script** fills a database with as many invoices as production has.
2. **Stream export** writes the file in parts.`

const seed = change("A", "test/seed.ts", `
+import { sql } from "../db/client"
+
+// Postgres makes the rows itself, so a million of them take a few seconds.
+export const seedInvoices = (count: number) => sql\`
+  INSERT INTO invoices (number, customer_id, total, currency)
+  SELECT 'INV-' || n, md5((n % 9000)::text)::uuid, (n * 37) % 90000, 'EUR'
+  FROM generate_series(1, \${count}) AS n\`
`)

const test = change("A", "test/export.test.ts", `
+import { exportInvoices } from "../jobs/export"
+import { countLines } from "./files"
+import { seedInvoices } from "./seed"
+
+test("exports as many invoices as production has", async () => {
+  await seedInvoices(2_318_440)
+  await exportInvoices("2026-12-27")
+  expect(await countLines("exports/2026-12-27.csv")).toBe(2_318_440)
+}, 600_000)
`)

const stream = change("M", "jobs/export.ts", `
@@ 9
 export async function exportInvoices(day: string) {
-  const invoices = await sql\`SELECT * FROM invoices ORDER BY id\`
-  const csv = invoices.map(toLine).join("\\n")
-  await upload(\`exports/\${day}.csv\`, csv)
+  const file = await openUpload(\`exports/\${day}.csv\`)
+  // Never more than 5,000 invoices in memory.
+  for await (const invoices of sql\`SELECT * FROM invoices ORDER BY id\`.cursor(5000))
+    await file.write(invoices.map(toLine).join("\\n") + "\\n")
+  await file.close()
 }
`)

const outOfMemory = `<--- Last few GCs --->
[4127] Mark-Compact 8171.2 (8214.6) -> 8169.8 (8216.1) MB
FATAL ERROR: Reached heap limit. JavaScript heap out of memory
Killed after 4m 12s`

export function nightly(playback: Playback) {
  const job = new Job("failed", { title: "Fix the nightly export", project: "web-dashboard" }, playback, 30)
  const crew = new Crew(job, [
    {
      key: "load", title: "Load script", model: "Haiku 5.5",
      brief: "Write a script that fills a test database with 2.3 million invoices in less than a minute.",
      steps: [
        { says: "Reading schema.sql", kind: "read", on: "db/schema.sql", takes: 0.6, output: "invoices has 14 columns, 4 of them are required." },
        { says: "Writing seed.ts", kind: "edit", on: "test/seed.ts", takes: 1.4, change: seed },
        { says: "Filling the database", kind: "commandExecution", on: "pnpm seed --invoices 2318440", takes: 1.2, output: "2,318,440 invoices in 21 s" },
      ],
      result: "2,318,440 invoices are there after 21 seconds.",
      checks: [
        { id: "count", pass: "The database holds as many invoices as production.", basis: project("ops/production.md"), check: "Count them.", run: "node checks/count.mjs invoices", evidence: "2,318,440 invoices." },
        { id: "fast", pass: "It takes less than a minute.", basis: practice, check: "Run it three times.", run: "node checks/seed-time.mjs --runs 3", evidence: "21, 20 and 22 seconds." },
      ],
      accepted: "**Load script** is accepted, both checks pass.",
    },
    {
      key: "stream", title: "Stream export", model: "Sol 6.2", after: ["load"],
      brief: "Fix the nightly export, so it finishes with 2.3 million invoices. Prove it with a test.",
      steps: [
        { says: "Reading export.ts", kind: "read", on: "jobs/export.ts", takes: 0.7, output: "exportInvoices() loads every invoice into one array." },
        { says: "Writing a test", kind: "edit", on: "test/export.test.ts", takes: 1.6, change: test },
        { says: "Running the test", kind: "commandExecution", on: "pnpm test export", takes: 1.6, fails: true, output: outOfMemory },
        { says: "Running the test again", kind: "commandExecution", on: "NODE_OPTIONS=--max-old-space-size=8192 pnpm test export", takes: 1.8, fails: true, output: outOfMemory },
      ],
      failure: {
        reason: "Out of memory twice",
        text: "Its test was killed twice at 8 GB of memory.",
        why: "It loads 2.3 million invoices into one array. A retry starts with the log of both runs, so it does not try the same again.",
        says: "**Stream export** starts again with the log of both runs.",
        again: "Both runs of your test ended at 8 GB, because exportInvoices() loads every invoice into one array. Read them in parts.",
        steps: [
          { says: "Editing export.ts", kind: "edit", on: "jobs/export.ts", takes: 3, change: stream },
          { says: "Running the test", kind: "commandExecution", on: "pnpm test export", takes: 3, output: passed(["exports as many invoices as production has"], "1m 48s") },
        ],
      },
      result: "The export writes 5,000 invoices at a time.",
      checks: [
        { id: "finish", pass: "The export finishes with all invoices.", basis: words("has not finished since Tuesday"), check: "Run it on 2,318,440 invoices.", run: "node checks/export.mjs", evidence: "Finished after 1m 46s with 2,318,440 lines." },
        { id: "memory", pass: "It never needs more than 500 MB.", basis: project("ops/servers.md"), check: "Measure the memory during the export.", run: "node checks/export-memory.mjs", evidence: "142 MB at most." },
        { id: "equal", pass: "The file looks as it did before Tuesday.", basis: practice, check: "Export Monday again and compare both files.", run: "node checks/export-same.mjs 2026-12-21", evidence: "2,204,118 of 2,204,118 lines are equal." },
      ],
      accepted: "**Stream export** is accepted, all 3 checks pass.",
    },
  ], () => `The nightly export finishes again.

- **Cause:** it loaded every invoice at once. On Tuesday they no longer fit into the 2 GB of its server.
- **Now:** it writes 5,000 invoices at a time. It needs 142 MB, also when there are more.
- **Missing days:** run \`pnpm export 2026-12-22\` for each of them.

All 5 checks and all 141 tests pass.`)
  job.hear(request, function* () {
    yield 300
    yield* job.call({ kind: "commandExecution", text: "tail -n 4 logs/export-2026-12-22.log" }, 0.5, "Reached heap limit. JavaScript heap out of memory")
    yield* job.call({ kind: "read", target: "jobs/export.ts" }, 0.4)
    yield* job.say(split)
    crew.start()
  })
  playback.seek(() => !!job.chat.question.get())
  playback.jump(4000)
  return job.chat
}
