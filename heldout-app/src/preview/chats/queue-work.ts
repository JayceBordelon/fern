// The tasks of the running session: what each agent does step by step, and what the Orchestrator checks.
import type { Check, Work } from "../job"

interface Part {
  steps: readonly Work[]
  checks: readonly Check[]
}

export const schema: Part = {
  steps: [
    { says: "Reading types.ts", takes: 0.9 },
    { says: "Reading client.ts", takes: 0.7 },
    { says: "Writing the table", takes: 1.8 },
    { says: "Writing the rollback", takes: 0.7 },
    { says: "Running the migration", takes: 1.1 },
  ],
  checks: [
    { run: "node checks/fields.mjs Job jobs", evidence: "9 of 9 fields have a column." },
    { run: "psql -f checks/next-job.sql", evidence: "Index Scan using jobs_ready_idx, 0.04 ms." },
    { run: "node checks/locks.mjs 0042_jobs", evidence: "It creates two tables and touches nothing else." },
    { run: "node checks/rollback.mjs 0042_jobs", evidence: "Both dumps are identical." },
  ],
}

export const claimLoop = {
  before: [
    { says: "Reading redis.ts", takes: 1.3 },
    { says: "Reading types.ts", takes: 1 },
    { says: "Writing claim.ts", takes: 3.4 },
    { says: "Running 6 tests", takes: 2 },
    { says: "Adding a lease", takes: 3 },
  ],
  after: [
    { says: "Running 9 tests", takes: 1.8 },
    { says: "Writing listen.ts", takes: 3 },
    { says: "Writing postgres.ts", takes: 3.4 },
    { says: "Testing the workers", takes: 2.6 },
  ],
  last: [{ says: "Running all tests", takes: 3 }],
  checks: [
    { run: "node checks/claim-once.mjs --workers 64", evidence: "10,000 claimed, none twice." },
    { run: "node checks/order.mjs --jobs 5000", evidence: "Same order on both." },
    { run: "pnpm tsc -p checks/queue-types", evidence: "tsc reports no error." },
    { run: "node checks/worker-tests.mjs", evidence: "31 of 31 pass on both." },
    { run: "node checks/idle.mjs --seconds 60", evidence: "2 statements in 60 seconds." },
  ],
}

export const loadTest: readonly Work[] = [
  { says: "Reading seed.mjs", takes: 1.1 },
  { says: "Writing the load test", takes: 2.8 },
  { says: "Measuring 8 workers", takes: 2.8 },
  { says: "Measuring 64 workers", takes: 3.6 },
  { says: "Measuring 256 workers", takes: 4 },
]

export const retries: Part & { again: readonly Work[] } = {
  steps: [
    { says: "Reading redis.ts", takes: 1.2 },
    { says: "Writing retry.ts", takes: 3 },
    { says: "Writing dead.ts", takes: 2.4 },
    { says: "Running 6 tests", takes: 2.4 },
  ],
  again: [
    { says: "Reading retry.ts", takes: 1.4 },
    { says: "Writing a test", takes: 2.6 },
    { says: "Running 7 tests", takes: 1.8 },
    { says: "Fixing retry.ts", takes: 1.2 },
    { says: "Fixing dead.ts", takes: 1.8 },
    { says: "Running 7 tests", takes: 1.8 },
  ],
  checks: [
    { run: "node checks/delays.mjs", evidence: "2, 4, 8 and 16 seconds on both." },
    { run: "node checks/limit.mjs", evidence: "Moved to dead_jobs after failure 5." },
    { run: "node checks/last-error.mjs --fresh", evidence: "dead_jobs holds error 5 of 5.", failed: "dead_jobs holds error 4 of 5. Repeated on a fresh database with the same result." },
    { run: "node checks/crash.mjs --kills 50", evidence: "50 kills. Every job is in exactly one table." },
  ],
}

export const backfill: Part = {
  steps: [
    { says: "Reading redis.ts", takes: 1.3 },
    { says: "Counting jobs", takes: 1.6 },
    { says: "Writing backfill.ts", takes: 3.2 },
    { says: "Trying a dry run", takes: 2 },
  ],
  checks: [
    { run: "node checks/compare-ids.mjs", evidence: "8,412 of 8,412 IDs are on both sides." },
    { run: "node checks/twice.mjs", evidence: "8,412 jobs, none of them ran twice." },
    { run: "node checks/resume.mjs --kills 20", evidence: "20 of 20 copies are complete." },
  ],
}

// What follows from the answer about the jobs that are past due.
export const answers = {
  run: {
    says: "Spreading the jobs", evidence: "1,204 jobs start between 0 and 598 seconds.",
    said: "Backfill spreads them over 10 minutes. I added that to its checks.", end: "1,204 jobs start spread over 10 minutes.",
  },
  skip: {
    says: "Skipping the jobs", evidence: "1,204 IDs in the log, none missing.",
    said: "Backfill skips them and logs their IDs. I added that to its checks.", end: "1,204 jobs were skipped, their IDs are in the log.",
  },
  own: {
    says: "Changing backfill.ts", evidence: "1,204 jobs follow it, none is lost.",
    said: "I passed your answer to Backfill and added it to its checks.", end: "1,204 jobs follow your answer.",
  },
}

export type Pick = keyof typeof answers

export const afterAnswer = (pick: Pick): readonly Work[] => [
  { says: answers[pick].says, takes: 2.8 },
  { says: "Trying a dry run", takes: 1.6 },
  { says: "Copying 8,412 jobs", takes: 3 },
]

export const switchOver: Part = {
  steps: [
    { says: "Reading flags.ts", takes: 1.1 },
    { says: "Adding the flag", takes: 1.4 },
    { says: "Editing index.ts", takes: 2.8 },
    { says: "Writing a test", takes: 2.6 },
    { says: "Running all tests", takes: 2.6 },
  ],
  checks: [
    { run: "node checks/both.mjs --jobs 1000", evidence: "1,000 of 1,000 IDs are in both." },
    { run: "node checks/live-switch.mjs", evidence: "All 12 workers follow within 5 seconds." },
    { run: "node checks/in-flight.mjs", evidence: "40 of 40 long jobs finish." },
    { run: "pnpm test --project before", evidence: "256 of 256 pass." },
  ],
}
