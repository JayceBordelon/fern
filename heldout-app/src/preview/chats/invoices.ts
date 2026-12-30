// A chat without agents: a question about the code, and its answer.
import type { Chat } from "../host"
import type { Job } from "../job"

const request = "INV-20417 and INV-20418 are missing in the report of last week. Why?"

const created = ` number    | created_at
-----------+------------------------
 INV-20417 | 2026-12-20 23:12:04+00
 INV-20418 | 2026-12-20 23:41:37+00
(2 rows)`

const answer = `They are in the report of the week before. The report counts weeks in UTC, and both invoices were created shortly after midnight in Berlin. In UTC that is still Sunday.

| Invoice | In Berlin | In UTC |
| --- | --- | --- |
| INV-20417 | Monday, 00:12 | Sunday, 23:12 |
| INV-20418 | Monday, 00:41 | Sunday, 23:41 |

The week starts in \`src/reports/weekly.ts\`, line 14:

\`\`\`ts
const from = startOfWeek(day, { timeZone: "UTC" })
\`\`\`

With \`Europe/Berlin\` there, both move to last week. Should I change that?`

function play(job: Job) {
  job.hear(request, function* () {
    yield 300
    yield* job.call({ kind: "commandExecution", text: "psql -c \"SELECT number, created_at FROM invoices WHERE number IN ('INV-20417', 'INV-20418')\"" }, 0.6, created)
    yield* job.call({ kind: "read", target: "src/reports/weekly.ts" }, 0.5)
    yield* job.say(answer)
  })
  return { more: 9000 }
}

export const invoices: Chat = { id: "plain", project: "payments-api", request, play }
