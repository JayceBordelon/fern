// The files of the running session, in the order in which the agents write them.
import { change } from "../change"

export const jobsTable = change("A", "db/migrations/0042_jobs.sql", `
+CREATE TABLE jobs (
+  id         uuid PRIMARY KEY,
+  kind       text NOT NULL,
+  payload    jsonb NOT NULL,
+  state      text NOT NULL DEFAULT 'ready',
+  attempts   int NOT NULL DEFAULT 0,
+  run_at     timestamptz NOT NULL DEFAULT now(),
+  locked_by  text,
+  beat_at    timestamptz,
+  last_error text
+);
+
+CREATE INDEX jobs_ready_idx ON jobs (run_at)
+  WHERE state = 'ready';
+
+CREATE TABLE dead_jobs (LIKE jobs INCLUDING ALL);
`)

export const jobsRollback = change("A", "db/migrations/0042_jobs.down.sql", `
+DROP TABLE dead_jobs;
+DROP TABLE jobs;
`)

const claimQuery = `
+import { sql } from "../../db/client"
+import type { Job } from "./types"
+
+export async function claim(worker: string): Promise<Job | null> {
+  const [job] = await sql<Job[]>\`
+    UPDATE jobs
+    SET state = 'running', locked_by = \${worker}, beat_at = now()
+    WHERE id = (
+      SELECT id FROM jobs
+      WHERE state = 'ready' AND run_at <= now()
+      ORDER BY run_at
+      LIMIT 1
+      FOR UPDATE SKIP LOCKED
+    )
+    RETURNING *\`
+  return job ?? null
+}`

export const claim = change("A", "src/queue/claim.ts", claimQuery)

export const claimWithLease = change("A", "src/queue/claim.ts", claimQuery + `
+
+// A worker that dies stops its heartbeat. Its job is free after the lease.
+const LEASE = "30 seconds"
+export async function release() {
+  return sql\`
+    UPDATE jobs SET state = 'ready', locked_by = NULL
+    WHERE state = 'running' AND beat_at < now() - \${LEASE}::interval\`
+}
`)

export const listen = change("A", "src/queue/listen.ts", `
+import { sql } from "../../db/client"
+
+// An idle worker sleeps until a job arrives or the next one is due.
+export async function waitForJob(timeout: number) {
+  let wake = () => {}
+  const due = new Promise<void>((resolve) => { wake = resolve })
+  const sub = await sql.listen("jobs", wake)
+  const timer = setTimeout(wake, timeout)
+  await due
+  clearTimeout(timer)
+  await sub.unlisten()
+}
`)

export const postgres = change("A", "src/queue/postgres.ts", `
+import { sql } from "../../db/client"
+import { claim, release } from "./claim"
+import { waitForJob } from "./listen"
+import { fail } from "./retry"
+import type { Job, Queue } from "./types"
+
+// An idle worker waits here, as it does on Redis today.
+const next = async (worker: string) => {
+  await release()
+  const job = await claim(worker)
+  if (job) return job
+  await waitForJob(60_000)
+  return claim(worker)
+}
+const add = async (job: Job) => {
+  await sql\`INSERT INTO jobs \${sql(job)}\`
+  await sql.notify("jobs", job.id)
+}
+const ack = (id: string) => sql\`DELETE FROM jobs WHERE id = \${id}\`
+const beat = (id: string) =>
+  sql\`UPDATE jobs SET beat_at = now() WHERE id = \${id}\`
+
+export const open = (): Queue => ({ add, claim: next, ack, fail, beat })
`)

export const loadTest = change("A", "bench/claim.mjs", `
+import { claim } from "../dist/queue/claim.js"
+import { arg, report, seed } from "./seed.mjs"
+
+const workers = Number(arg("--workers"))
+await seed(100_000)
+
+const times = await Promise.all(Array.from({ length: workers }, async (_, i) => {
+  const own = []
+  for (let n = 0; n < 200; n++) {
+    const from = performance.now()
+    await claim("w" + i)
+    own.push(performance.now() - from)
+  }
+  return own
+}))
+
+report(times.flat(), [50, 95])
`)

// The first attempt moves a dead job before its last error is stored.
const retry = (dead: string) => `
+import { sql } from "../../db/client"
+import { moveToDead } from "./dead"
+import { MAX_ATTEMPTS, delay } from "./redis"
+import type { Job } from "./types"
+
+export async function fail(job: Job, error: Error) {
+  const attempts = job.attempts + 1
+  if (attempts >= MAX_ATTEMPTS) return ${dead}
+  await sql\`
+    UPDATE jobs
+    SET state = 'ready', attempts = \${attempts},
+        last_error = \${error.message},
+        run_at = now() + \${delay(attempts)}::interval
+    WHERE id = \${job.id}\`
+}
`
export const retryLosesError = change("A", "src/queue/retry.ts", retry("moveToDead(job.id)"))
export const retryKeepsError = change("A", "src/queue/retry.ts", retry("moveToDead(job.id, error)"))

export const deadLosesError = change("A", "src/queue/dead.ts", `
+import { sql } from "../../db/client"
+
+export async function moveToDead(id: string) {
+  await sql.begin(async (tx) => {
+    const [job] = await tx\`DELETE FROM jobs WHERE id = \${id} RETURNING *\`
+    await tx\`INSERT INTO dead_jobs \${tx(job)}\`
+  })
+}
`)
export const deadKeepsError = change("A", "src/queue/dead.ts", `
+import { sql } from "../../db/client"
+
+export async function moveToDead(id: string, error: Error) {
+  await sql.begin(async (tx) => {
+    const [job] = await tx\`DELETE FROM jobs WHERE id = \${id} RETURNING *\`
+    const last = { attempts: job.attempts + 1, last_error: error.message }
+    await tx\`INSERT INTO dead_jobs \${tx({ ...job, ...last })}\`
+  })
+}
`)

export const retryTest = change("M", "test/retry.test.ts", `
@@ 148
   expect(await size()).toBe(0)
 })
+
+test("a dead job keeps its last error", async () => {
+  const job = await add({ kind: "label" })
+  for (let n = 1; n <= 5; n++) await failWith(job.id, "error " + n)
+  expect((await dead(job.id)).last_error).toBe("error 5")
+})
`)

const backfillCopy = (read: string) => `
+import { sql } from "../../db/client"
+import { read, redis } from "./redis"
+import type { Job } from "./types"
+
+export async function backfill(batch = 500) {
+  for await (const keys of redis.scanIterator({ MATCH: "job:*", COUNT: batch })) {
+    const jobs: Job[] = ${read}
+    await sql\`
+      INSERT INTO jobs \${sql(jobs)}
+      ON CONFLICT (id) DO NOTHING\`
+  }
+}`
export const backfill = change("A", "src/queue/backfill.ts", backfillCopy("await read(keys)"))

// What each answer of the user adds.
export const backfillAnswered = {
  run: change("A", "src/queue/backfill.ts", backfillCopy("(await read(keys)).map(spread)") + `
+
+// Past due jobs would all start at once. Spread them over ten minutes.
+function spread(job: Job) {
+  if (job.runAt > Date.now()) return job
+  return { ...job, runAt: Date.now() + Math.random() * 600_000 }
+}
`),
  skip: change("A", "src/queue/backfill.ts", backfillCopy("(await read(keys)).filter(wanted)") + `
+
+// Past due jobs are skipped on purpose. Their IDs go to the log.
+function wanted(job: Job) {
+  if (job.runAt > Date.now()) return true
+  console.log("skipped", job.id)
+  return false
+}
`),
  own: change("A", "src/queue/backfill.ts", backfillCopy("(await read(keys)).map(hold)") + `
+
+// Past due jobs wait in the state "held" until a rule releases them.
+function hold(job: Job) {
+  if (job.runAt > Date.now()) return job
+  return { ...job, state: "held" }
+}
`),
}

export const flag = change("M", "src/config/flags.ts", `
@@ 4
 export const flags = {
   newRates: flag("NEW_RATES", false),
+  // Where workers read jobs from. Both queues get every new job.
+  queue: flag("QUEUE", "redis"),
 }
`)

export const pickQueue = change("M", "src/queue/index.ts", `
@@ 1
+import { flags } from "../config/flags"
+import * as postgres from "./postgres"
 import * as redis from "./redis"
+import type { Job, Queue } from "./types"
 
-export const queue = redis.open()
+const queues = { redis: redis.open(), postgres: postgres.open() }
+const active = () => queues[flags.queue()]
+
+export const queue: Queue = {
+  ...queues.redis,
+  // Both get every new job, so switching back loses nothing.
+  add: async (job: Job) => {
+    await Promise.all([queues.redis.add(job), queues.postgres.add(job)])
+  },
+  claim: (worker) => active().claim(worker),
+}
`)

export const switchTest = change("A", "test/switch.test.ts", `
+import { expect, test } from "vitest"
+import { flags } from "../src/config/flags"
+import { queue } from "../src/queue"
+import { claimAll, jobs } from "./helpers"
+
+test("a switch and back loses no job", async () => {
+  const sent = await jobs(1_000)
+  const early = await claimAll(queue, 300)
+  flags.set("queue", "postgres")
+  const middle = await claimAll(queue, 400)
+  flags.set("queue", "redis")
+  const late = await claimAll(queue, 300)
+  expect(new Set([...early, ...middle, ...late])).toEqual(new Set(sent))
+})
`)
