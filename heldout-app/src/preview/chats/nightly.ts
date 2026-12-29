// A chat in which an agent has failed.
import { Job } from "../job"
import type { Playback } from "../playback"
import { Crew } from "./crew"

const request = "The nightly export of all invoices has not finished since Tuesday. Find out why and fix it."

const split = `The export reads all invoices at once, and since Tuesday there are more than its server can hold. So it has to write the file in parts.

To prove that this works, the first of two tasks fills a database with as many invoices as production has.`

const done = `The nightly export finishes again.

- **Cause:** it loaded every invoice at once. On Tuesday they no longer fit into the 2 GB of its server.
- **Now:** it writes 5,000 invoices at a time. It needs 142 MB, also when there are more.
- **Missing days:** run \`pnpm export 2026-12-22\` for each of them.

All 5 checks and all 141 tests pass.`

const left = `The nightly export still does not finish, because **Stream export** stays as it is.

- **Cause:** it loads every invoice at once, and they no longer fit into its 2 GB.
- **Missing days:** there has been no file since Tuesday.
- **Another attempt:** it can start at any time. **Load script** fills the database for it.`

export function nightly(playback: Playback) {
  const job = new Job("failed", { title: "Fix the nightly export", project: "web-dashboard" }, playback, 30)
  const crew = new Crew(job, [
    {
      key: "load", title: "Load script",
      steps: [{ says: "Reading schema.sql", takes: 0.6 }, { says: "Writing seed.ts", takes: 1.4 }, { says: "Filling the database", takes: 1.2 }],
      checks: [
        { run: "node checks/count.mjs invoices", evidence: "2,318,440 invoices." },
        { run: "node checks/seed-time.mjs --runs 3", evidence: "21, 20 and 22 seconds." },
      ],
      accepted: "**Load script** is accepted, both checks pass.",
    },
    {
      key: "stream", title: "Stream export", after: ["load"],
      steps: [{ says: "Reading export.ts", takes: 0.7 }, { says: "Writing a test", takes: 1.6 }, { says: "Running the test", takes: 1.6 }, { says: "Running the test again", takes: 1.8 }],
      failure: {
        why: "Its test was killed twice at 8 GB of memory, because it loads 2.3 million invoices into one array. A new attempt starts with the log of both runs, so it does not repeat them.",
        text: "Should Stream export try again?", options: ["Try again", "Leave it as it is"], says: "**Stream export** starts again with the log of both runs.", left,
        steps: [{ says: "Editing export.ts", takes: 3 }, { says: "Running the test", takes: 3 }],
      },
      checks: [
        { run: "node checks/export.mjs", evidence: "Finished after 1m 46s with 2,318,440 lines." },
        { run: "node checks/export-memory.mjs", evidence: "142 MB at most." },
        { run: "node checks/export-same.mjs 2026-12-21", evidence: "2,204,118 of 2,204,118 lines are equal." },
      ],
      accepted: "**Stream export** is accepted, all 3 checks pass.",
    },
  ], () => done)
  job.hear(request, function* () {
    yield 300
    yield* job.call({ kind: "commandExecution", text: "tail -n 4 logs/export-2026-12-22.log" }, 0.5, "Reached heap limit. JavaScript heap out of memory")
    yield* job.call({ kind: "read", target: "jobs/export.ts" }, 0.4)
    yield* job.say(split)
    crew.start()
  })
  playback.seek(() => job.chat.questions.get().length > 0)
  playback.jump(4000)
  return job.chat
}
