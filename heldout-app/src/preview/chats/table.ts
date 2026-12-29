// A chat in which work has just been sent back.
import { Job } from "../job"
import type { Playback } from "../playback"
import { Crew } from "./crew"

const request = "The invoice table freezes with more than 5,000 invoices. Make it smooth. Sorting and ⌘F have to work as before."

const split = `The table draws every row and sorts them on the main thread, so the page stands still while it does. I split the job into two tasks that run at the same time, one for the drawing and one for the sorting.`

const done = `The invoice table stays smooth with 10,000 invoices.

- **Rows:** all of them stay in the page, and the browser draws only those on screen. ⌘F finds every invoice.
- **Sorting:** runs in a worker, with the same order as before.

All 5 checks and all 188 tests pass.`

export function table(playback: Playback) {
  const job = new Job("returned", { title: "Speed up the invoice table", project: "web-dashboard" }, playback, 30)
  const crew = new Crew(job, [
    {
      key: "rows", title: "Table rows",
      steps: [{ says: "Reading InvoiceTable.tsx", takes: 0.8 }, { says: "Editing InvoiceTable.tsx", takes: 2.6 }, { says: "Running 12 tests", takes: 1.4 }],
      returned: {
        says: "**Table rows** goes back, 2 of 3 checks pass. Scrolling is smooth now, but ⌘F no longer finds an invoice that is off screen. Before the change it did.", pause: 9,
        steps: [{ says: "Reading InvoiceTable.tsx", takes: 1.4 }, { says: "Editing InvoiceTable.tsx", takes: 3 }, { says: "Editing InvoiceRow.tsx", takes: 2.2 }, { says: "Running 12 tests", takes: 1.8 }],
      },
      checks: [
        { run: "node checks/scroll.mjs --rows 10000", evidence: "58 frames per second, 55 at the slowest moment." },
        { run: "node checks/find.mjs INV-20931", evidence: "1 match, and the page scrolls to it.", failed: "0 matches for INV-20931. Without the change there is 1." },
        { run: "node checks/focus.mjs --rows 200", evidence: "The focus is on the same row." },
      ],
      accepted: "**Table rows** is accepted on its second attempt, all 3 checks pass.",
    },
    {
      key: "sorting", title: "Sorting",
      steps: [{ says: "Reading useSorted.ts", takes: 0.6 }, { says: "Writing the worker", takes: 1.2 }, { says: "Editing useSorted.ts", takes: 1.2 }, { says: "Running 5 tests", takes: 0.8 }],
      checks: [
        { run: "node checks/sort-order.mjs --rows 10000", evidence: "6 of 6 columns are equal." },
        { run: "node checks/sort-delay.mjs", evidence: "14 ms at most." },
      ],
      accepted: "**Sorting** is accepted, both checks pass.",
    },
  ], () => done)
  job.hear(request, function* () {
    yield 300
    yield* job.call({ kind: "read", target: "src/invoices/InvoiceTable.tsx" }, 0.4)
    yield* job.call({ kind: "commandExecution", text: "node checks/scroll.mjs --rows 10000" }, 0.8, "4 frames per second. A sort blocks the page for 1,240 ms.")
    yield* job.say(split)
    crew.start()
  })
  playback.seek(() => crew.agents.get("rows")!.row.get().state === "returned" && crew.accepted("sorting"))
  playback.jump(400)
  return job.chat
}
