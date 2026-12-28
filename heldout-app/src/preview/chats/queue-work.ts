// The tasks of the running session: what each agent does step by step, and the checks it never sees.
import type { Check, Work } from "../job"
import { passed, practice, project, words } from "./basis"
import {
  backfill, backfillAnswered, claim, claimWithLease, deadKeepsError, deadLosesError, flag, jobsRollback, jobsTable, listen, loadTest,
  pickQueue, postgres, retryKeepsError, retryLosesError, retryTest, switchTest,
} from "./queue-changes"

export const schema = {
  brief: "Add a jobs table that holds everything a Redis job holds today. Write the migration and its rollback.",
  steps: [
    { says: "Reading types.ts", kind: "read", on: "src/queue/types.ts", takes: 0.9, output: "A job has 9 fields." },
    { says: "Reading client.ts", kind: "read", on: "db/client.ts", takes: 0.7, output: "postgres.js with one pool of 20 connections." },
    { says: "Writing the table", kind: "edit", on: "db/migrations/0042_jobs.sql", takes: 1.8, change: jobsTable },
    { says: "Writing rollback", kind: "edit", on: "db/migrations/0042_jobs.down.sql", takes: 0.7, change: jobsRollback },
    { says: "Migrating", kind: "commandExecution", on: "pnpm db:migrate && pnpm db:rollback", takes: 1.1, output: "0042_jobs applied in 38 ms\n0042_jobs reverted in 11 ms" },
  ] satisfies Work[],
  checks: [
    { id: "fields", pass: "Every field of a Redis job has a column.", basis: project("src/queue/types.ts"),
      check: "Compare the Job type with the table.", run: "node checks/fields.mjs Job jobs", evidence: "9 of 9 fields have a column." },
    { id: "index", pass: "Finding the next job uses an index.", basis: practice,
      check: "EXPLAIN on a table with a million rows.", run: "psql -f checks/next-job.sql", evidence: "Index Scan using jobs_ready_idx, 0.04 ms." },
    { id: "locks", pass: "The migration locks no table that is in use.", basis: words("Workers must not notice"),
      check: "Run it while pg_locks is watched.", run: "node checks/locks.mjs 0042_jobs", evidence: "It creates two tables and touches nothing else." },
    { id: "rollback", pass: "The rollback leaves the old schema.", basis: words("able to switch back"),
      check: "Dump the schema, migrate up and down, dump it again.", run: "node checks/rollback.mjs 0042_jobs", evidence: "Both dumps are identical." },
  ] satisfies Check[],
}

const claimTests = [
  "claims the job that is due first", "skips a job that another worker holds", "returns null when nothing is due", "leaves a job alone until it is due",
  "sets the worker and the first heartbeat", "claims 1,000 jobs with 16 workers, none twice",
]
const leaseTests = ["frees a job after 30 seconds without a heartbeat", "keeps a job whose worker still beats", "frees many jobs in one statement"]

export const claimLoop = {
  brief: "Claim jobs from Postgres with SKIP LOCKED, the job that is due first comes first. Offer the same functions as the Redis queue.",
  before: [
    { says: "Reading redis.ts", kind: "read", on: "src/queue/redis.ts", takes: 1.3, output: "claim() uses BRPOPLPUSH on queue:ready." },
    { says: "Reading types.ts", kind: "read", on: "src/queue/types.ts", takes: 1, output: "Queue has add, claim, ack, fail and beat." },
    { says: "Writing claim.ts", kind: "edit", on: "src/queue/claim.ts", takes: 3.4, change: claim },
    { says: "Running 6 tests", kind: "commandExecution", on: "pnpm test claim", takes: 2, output: passed(claimTests, "412 ms") },
    { says: "Adding a lease", kind: "edit", on: "src/queue/claim.ts", takes: 3, change: claimWithLease },
  ] satisfies Work[],
  after: [
    { says: "Running 9 tests", kind: "commandExecution", on: "pnpm test claim", takes: 1.8, output: passed([...claimTests, ...leaseTests], "586 ms") },
    { says: "Writing listen.ts", kind: "edit", on: "src/queue/listen.ts", takes: 3, change: listen },
    { says: "Writing the queue", kind: "edit", on: "src/queue/postgres.ts", takes: 3.4, change: postgres },
    { says: "Testing workers", kind: "commandExecution", on: "QUEUE=postgres pnpm test worker", takes: 2.6,
      output: " ✓ test/worker.test.ts (31 tests)\n\n Tests  31 passed (31)\n Time   2.31 s" },
  ] satisfies Work[],
  last: [
    { says: "Running all tests", kind: "commandExecution", on: "pnpm test", takes: 3, output: " ✓ src (143 tests)\n ✓ test (113 tests)\n\n Tests  256 passed (256)\n Time   19.4 s" },
  ] satisfies Work[],
  checks: [
    { id: "once", pass: "Two workers never get the same job.", basis: words("without losing a job"),
      check: "Claim 10,000 jobs with 64 workers.", run: "node checks/claim-once.mjs --workers 64", evidence: "10,000 claimed, none twice." },
    { id: "order", pass: "Jobs are claimed in the order they are due.", basis: project("src/queue/redis.ts"),
      check: "Claim 5,000 jobs from both queues.", run: "node checks/order.mjs --jobs 5000", evidence: "Same order on both." },
    { id: "same", pass: "Its functions match the Redis queue.", basis: words("Workers must not notice"),
      check: "Type check both against Queue.", run: "pnpm tsc -p checks/queue-types", evidence: "tsc reports no error." },
    { id: "worker", pass: "The worker tests pass without a change.", basis: words("Workers must not notice"),
      check: "Run them on both queues.", run: "node checks/worker-tests.mjs", evidence: "31 of 31 pass on both." },
    { id: "idle", pass: "An idle worker does not poll in a loop.", basis: practice,
      check: "Count the statements of an idle worker.", run: "node checks/idle.mjs --seconds 60", evidence: "2 statements in 60 seconds." },
  ] satisfies Check[],
}

export const load = {
  brief: "Measure how long a claim takes with 8, 64 and 256 workers. Report p50 and p95.",
  steps: [
    { says: "Reading seed.mjs", kind: "read", on: "bench/seed.mjs", takes: 1.1, output: "seed(n) fills the table with n jobs." },
    { says: "Writing the load test", kind: "edit", on: "bench/claim.mjs", takes: 2.8, change: loadTest },
    { says: "Measuring 8 workers", kind: "commandExecution", on: "node bench/claim.mjs --workers 8", takes: 2.8, output: "1,600 claims\np50  1.2 ms\np95  2.0 ms" },
    { says: "Measuring 64 workers", kind: "commandExecution", on: "node bench/claim.mjs --workers 64", takes: 3.6, output: "12,800 claims\np50  1.9 ms\np95  4.1 ms" },
    { says: "Measuring 256 workers", kind: "commandExecution", on: "node bench/claim.mjs --workers 256", takes: 4, output: "51,200 claims\np50  6.3 ms\np95  22.0 ms" },
  ] satisfies Work[],
}

const retryTests = [
  "waits 2 seconds after the first failure", "doubles the delay with every failure", "counts the attempts", "keeps the error of each failure",
  "gives the job back to any worker", "moves a job to dead_jobs after the fifth failure",
]
const lastError = "a dead job keeps its last error"

export const retries = {
  brief: "Retry failed jobs with the same delays as today. After the fifth failure, move the job to dead_jobs.",
  steps: [
    { says: "Reading redis.ts", kind: "read", on: "src/queue/redis.ts", takes: 1.2, output: "MAX_ATTEMPTS is 5, the delay doubles from 2 seconds." },
    { says: "Writing retry.ts", kind: "edit", on: "src/queue/retry.ts", takes: 3, change: retryLosesError },
    { says: "Writing dead.ts", kind: "edit", on: "src/queue/dead.ts", takes: 2.4, change: deadLosesError },
    { says: "Running 6 tests", kind: "commandExecution", on: "pnpm test retry", takes: 2.4, output: passed(retryTests, "731 ms") },
  ] satisfies Work[],
  followUp: "A dead job keeps error 4, not error 5. In src/queue/retry.ts, fail() calls moveToDead before the last error is stored. Store it in the same transaction.",
  again: [
    { says: "Reading retry.ts", kind: "read", on: "src/queue/retry.ts", takes: 1.4, output: "fail() returns before the last error is stored." },
    { says: "Writing a test", kind: "edit", on: "test/retry.test.ts", takes: 2.6, change: retryTest },
    { says: "Running 7 tests", kind: "commandExecution", on: "pnpm test retry", takes: 1.8, fails: true,
      output: [...retryTests.map((test) => " ✓ " + test), " ✗ " + lastError, "   expected 'error 4' to be 'error 5'", "", " Tests  1 failed, 6 passed (7)"].join("\n") },
    { says: "Fixing retry.ts", kind: "edit", on: "src/queue/retry.ts", takes: 1.2, change: retryKeepsError },
    { says: "Fixing dead.ts", kind: "edit", on: "src/queue/dead.ts", takes: 1.8, change: deadKeepsError },
    { says: "Running 7 tests", kind: "commandExecution", on: "pnpm test retry", takes: 1.8, output: passed([...retryTests, lastError], "764 ms") },
  ] satisfies Work[],
  checks: [
    { id: "delays", pass: "Each retry waits as long as it does today.", basis: project("src/queue/redis.ts"),
      check: "Compare the delays of both queues.", run: "node checks/delays.mjs", evidence: "2, 4, 8 and 16 seconds on both." },
    { id: "limit", pass: "A job is dead after its fifth failure, not before.", basis: project("src/queue/redis.ts"),
      check: "Fail one job again and again.", run: "node checks/limit.mjs", evidence: "Moved to dead_jobs after failure 5." },
    { id: "last", pass: "A dead job keeps the error of its last failure.", basis: project("ops/dead-jobs.md"),
      check: "Fail one job five times with five errors.", run: "node checks/last-error.mjs --fresh", evidence: "dead_jobs holds error 5 of 5.",
      failed: "dead_jobs holds error 4 of 5. Repeated on a fresh database with the same result." },
    { id: "one", pass: "A crash never leaves a job in both tables or in none.", basis: words("without losing a job"),
      check: "Kill the worker during the move, 50 times.", run: "node checks/crash.mjs --kills 50", evidence: "50 kills. Every job is in exactly one table." },
  ] satisfies Check[],
}

export const copy = {
  brief: "Copy waiting and delayed jobs from Redis to Postgres while both queues run. No job may run twice.",
  steps: [
    { says: "Reading redis.ts", kind: "read", on: "src/queue/redis.ts", takes: 1.3, output: "Delayed jobs wait in the sorted set queue:later." },
    { says: "Counting jobs", kind: "commandExecution", on: "redis-cli --scan --pattern 'job:*' | wc -l", takes: 1.6, output: "8412" },
    { says: "Writing backfill.ts", kind: "edit", on: "src/queue/backfill.ts", takes: 3.2, change: backfill },
    { says: "Trying a dry run", kind: "commandExecution", on: "pnpm backfill --dry-run", takes: 2, output: "7,208 waiting\n1,204 delayed and past due\n0 written, this was a dry run" },
  ] satisfies Work[],
  answered: {
    run: { says: "Spreading jobs", output: "7,208 waiting\n1,204 spread over 10 minutes\n0 written, this was a dry run", check: "Past due jobs start within 10 minutes, not at once.", evidence: "1,204 jobs start between 0 and 598 seconds." },
    skip: { says: "Skipping jobs", output: "7,208 waiting\n1,204 skipped, IDs in the log\n0 written, this was a dry run", check: "Every skipped job is in the log with its ID.", evidence: "1,204 IDs in the log, none missing." },
    own: { says: "Updating backfill", output: "7,208 waiting\n1,204 held for your rule\n0 written, this was a dry run", check: "Past due jobs follow your answer.", evidence: "1,204 jobs follow it, none is lost." },
  },
  checks: [
    { id: "complete", pass: "Every job in Redis is in Postgres after the copy.", basis: words("without losing a job"),
      check: "Compare the IDs on both sides.", run: "node checks/compare-ids.mjs", evidence: "8,412 of 8,412 IDs are on both sides." },
    { id: "twice", pass: "No job runs twice while both queues run.", basis: words("without losing a job"),
      check: "Run workers on both during the copy and count.", run: "node checks/twice.mjs", evidence: "8,412 jobs ran, each of them once." },
    { id: "resume", pass: "A copy that stops halfway can go on.", basis: practice,
      check: "Kill it at a random point and start it again, 20 times.", run: "node checks/resume.mjs --kills 20", evidence: "20 of 20 copies are complete." },
  ] satisfies Check[],
}

export type Pick = keyof typeof copy.answered

export const afterAnswer = (pick: Pick): Work[] => [
  { says: copy.answered[pick].says, kind: "edit", on: "src/queue/backfill.ts", takes: 2.8, change: backfillAnswered[pick] },
  { says: "Trying a dry run", kind: "commandExecution", on: "pnpm backfill --dry-run", takes: 1.6, output: copy.answered[pick].output },
  { says: "Copying jobs", kind: "commandExecution", on: "pnpm backfill --batch 500", takes: 3, output: "2,000 of 8,412\n4,000 of 8,412\n6,000 of 8,412\n8,412 of 8,412\nDone in 41 s" },
]

export const switchOver = {
  brief: "Put the queue behind a flag. New jobs go to both queues, workers read from one. The flag can change while they run.",
  steps: [
    { says: "Reading flags.ts", kind: "read", on: "src/config/flags.ts", takes: 1.1, output: "Flags are read again every 5 seconds." },
    { says: "Adding the flag", kind: "edit", on: "src/config/flags.ts", takes: 1.4, change: flag },
    { says: "Editing index.ts", kind: "edit", on: "src/queue/index.ts", takes: 2.8, change: pickQueue },
    { says: "Writing a test", kind: "edit", on: "test/switch.test.ts", takes: 2.6, change: switchTest },
    { says: "Running all tests", kind: "commandExecution", on: "pnpm test", takes: 2.6, output: " ✓ src (143 tests)\n ✓ test (115 tests)\n\n Tests  258 passed (258)\n Time   20.1 s" },
  ] satisfies Work[],
  checks: [
    { id: "both", pass: "Every new job is in both queues.", basis: words("able to switch back"),
      check: "Add jobs and compare the IDs.", run: "node checks/both.mjs --jobs 1000", evidence: "1,000 of 1,000 IDs are in both." },
    { id: "live", pass: "The flag changes without a restart.", basis: words("Workers must not notice"),
      check: "Change it under load and watch the workers.", run: "node checks/live-switch.mjs", evidence: "All 12 workers follow within 5 seconds." },
    { id: "flight", pass: "A job claimed before the change still finishes.", basis: words("without losing a job"),
      check: "Change the flag during long jobs.", run: "node checks/in-flight.mjs", evidence: "40 of 40 long jobs finish." },
    { id: "unset", pass: "Without the flag, nothing changes.", basis: practice,
      check: "Run the old tests without it.", run: "pnpm test --project before", evidence: "256 of 256 pass." },
  ] satisfies Check[],
}
