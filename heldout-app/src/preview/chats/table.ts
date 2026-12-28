// A chat in which work has just been sent back.
import { change } from "../change"
import { Job } from "../job"
import type { Playback } from "../playback"
import { passed, practice, suite, words } from "./basis"
import { Crew } from "./crew"

const request = "The invoice table freezes with more than 5,000 invoices. Make it smooth. Sorting and ⌘F have to work as before."

const split = `The table draws every row and sorts them on the main thread, so the page stands still while it does. Two tasks:

1. **Table rows** draws only what is on screen.
2. **Sorting** moves to a worker.`

const virtualRows = change("M", "src/invoices/InvoiceTable.tsx", `
@@ 1
+import { useRef } from "react"
+import { useVirtualizer } from "@tanstack/react-virtual"
 import { InvoiceRow } from "./InvoiceRow"
 import { useSorted } from "./useSorted"
@@ 12
 export function InvoiceTable({ invoices, by }: Props) {
   const rows = useSorted(invoices, by)
+  const table = useRef<HTMLDivElement>(null)
+  const list = useVirtualizer({
+    count: rows.length,
+    getScrollElement: () => table.current,
+    estimateSize: () => 40,
+  })
   return (
-    <div role="table" className="table">
-      {rows.map((row) => <InvoiceRow key={row.id} row={row} />)}
+    <div role="table" className="table" ref={table}>
+      <div style={{ height: list.getTotalSize() }}>
+        {list.getVirtualItems().map(({ index, start }) => (
+          <InvoiceRow key={rows[index].id} row={rows[index]} top={start} />
+        ))}
+      </div>
     </div>
   )
 }
`)

const skippedRows = change("M", "src/invoices/InvoiceTable.tsx", `
@@ 1
 import { InvoiceRow } from "./InvoiceRow"
 import { useSorted } from "./useSorted"
+
+// The browser does not draw rows that are off screen, but they stay in the page, so ⌘F finds them.
+const offScreen = { contentVisibility: "auto", containIntrinsicSize: "auto 40px" } as const
@@ 12
 export function InvoiceTable({ invoices, by }: Props) {
   const rows = useSorted(invoices, by)
   return (
     <div role="table" className="table">
-      {rows.map((row) => <InvoiceRow key={row.id} row={row} />)}
+      {rows.map((row) => <InvoiceRow key={row.id} row={row} style={offScreen} />)}
     </div>
   )
 }
`)

const row = change("M", "src/invoices/InvoiceRow.tsx", `
@@ 6
-export function InvoiceRow({ row }: Props) {
+export const InvoiceRow = memo(function InvoiceRow({ row, style }: Props) {
   return (
-    <div role="row" className="row">
+    <div role="row" className="row" style={style}>
       <span role="cell">{row.number}</span>
       <span role="cell">{row.customer}</span>
       <Money value={row.total} currency={row.currency} />
     </div>
   )
-}
+})
`)

const worker = change("A", "src/invoices/sort.worker.ts", `
+import { compare } from "./compare"
+
+// Sends back only the order, so no invoice is copied twice.
+self.onmessage = ({ data: { id, invoices, by } }) => {
+  const order = invoices.map((_, i) => i)
+  order.sort((a, b) => compare(invoices[a], invoices[b], by))
+  self.postMessage({ id, order })
+}
`)

const useSorted = change("M", "src/invoices/useSorted.ts", `
@@ 1
-import { useMemo } from "react"
-import { compare } from "./compare"
+import { useEffect, useState } from "react"
+import { sortInWorker } from "./sort"
 import type { Invoice, SortBy } from "./types"
 
 export function useSorted(invoices: Invoice[], by: SortBy) {
-  return useMemo(() => [...invoices].sort((a, b) => compare(a, b, by)), [invoices, by])
+  const [rows, setRows] = useState(invoices)
+  useEffect(() => sortInWorker(invoices, by, setRows), [invoices, by])
+  return rows
 }
`)

export function table(playback: Playback) {
  const job = new Job("returned", { title: "Speed up the invoice table", project: "web-dashboard" }, playback, 30)
  const crew = new Crew(job, [
    {
      key: "rows", title: "Table rows", model: "Opus 5.6",
      brief: "Make InvoiceTable smooth with 10,000 invoices. The rows keep their look.",
      steps: [
        { says: "Reading InvoiceTable.tsx", kind: "read", on: "src/invoices/InvoiceTable.tsx", takes: 0.8, output: "Every invoice is a row in the page." },
        { says: "Editing InvoiceTable.tsx", kind: "edit", on: "src/invoices/InvoiceTable.tsx", takes: 2.6, change: virtualRows },
        { says: "Running 12 tests", kind: "commandExecution", on: "pnpm test invoices", takes: 1.4, output: suite("src/invoices/InvoiceTable.test.tsx", 12, "1.12 s") },
      ],
      returned: {
        result: "The table draws 24 rows instead of 10,000.",
        says: "**Table rows** goes back, 2 of 3 checks pass. Scrolling is smooth now, but ⌘F no longer finds an invoice that is off screen. Before the change it did.",
        reason: "⌘F misses rows", pause: 9,
        followUp: "⌘F finds only the invoices on screen. With 10,000 invoices, a search for INV-20931 gives 0 matches. Before your change it gave 1. Keep every row in the page.",
        steps: [
          { says: "Reading your change", kind: "read", on: "src/invoices/InvoiceTable.tsx", takes: 1.4, output: "useVirtualizer removes rows that are off screen." },
          { says: "Editing InvoiceTable.tsx", kind: "edit", on: "src/invoices/InvoiceTable.tsx", takes: 3, change: skippedRows },
          { says: "Editing InvoiceRow.tsx", kind: "edit", on: "src/invoices/InvoiceRow.tsx", takes: 2.2, change: row },
          { says: "Running 12 tests", kind: "commandExecution", on: "pnpm test invoices", takes: 1.8, output: suite("src/invoices/InvoiceTable.test.tsx", 12, "1.09 s") },
        ],
      },
      result: "All rows stay in the page. The browser skips drawing those that are off screen.",
      checks: [
        { id: "smooth", pass: "Scrolling stays smooth with 10,000 invoices.", basis: words("Make it smooth"), check: "Scroll through all of them and count frames.", run: "node checks/scroll.mjs --rows 10000", evidence: "58 frames per second, 55 at the slowest moment." },
        { id: "find", pass: "⌘F finds an invoice that is off screen.", basis: words("Sorting and ⌘F have to work as before"), check: "Search for the last invoice from the top of the table.", run: "node checks/find.mjs INV-20931", evidence: "1 match, and the page scrolls to it.", failed: "0 matches for INV-20931. Without the change there is 1." },
        { id: "focus", pass: "The keyboard focus stays while the table scrolls.", basis: practice, check: "Move 200 rows down and up again.", run: "node checks/focus.mjs --rows 200", evidence: "The focus is on the same row." },
      ],
      accepted: "**Table rows** is accepted on its second attempt, all 3 checks pass.",
    },
    {
      key: "sorting", title: "Sorting", model: "Haiku 5.5",
      brief: "Sort invoices in a worker. The order stays the same for every column.",
      steps: [
        { says: "Reading useSorted.ts", kind: "read", on: "src/invoices/useSorted.ts", takes: 0.6, output: "It sorts during the render." },
        { says: "Writing the worker", kind: "edit", on: "src/invoices/sort.worker.ts", takes: 1.2, change: worker },
        { says: "Editing useSorted.ts", kind: "edit", on: "src/invoices/useSorted.ts", takes: 1.2, change: useSorted },
        { says: "Running 5 tests", kind: "commandExecution", on: "pnpm test useSorted", takes: 0.8, output: passed(["sorts by date", "sorts by customer", "sorts by total across currencies", "keeps the order of equal rows", "drops the answer to an older question"], "402 ms") },
      ],
      result: "Invoices are sorted in a worker.",
      checks: [
        { id: "order", pass: "Every column sorts as before.", basis: words("Sorting and ⌘F have to work as before"), check: "Compare both orders for 6 columns.", run: "node checks/sort-order.mjs --rows 10000", evidence: "6 of 6 columns are equal." },
        { id: "still", pass: "The page answers while it sorts.", basis: words("Make it smooth"), check: "Click during a sort and measure the delay.", run: "node checks/sort-delay.mjs", evidence: "14 ms at most." },
      ],
      accepted: "**Sorting** is accepted, both checks pass.",
    },
  ], () => `The invoice table stays smooth with 10,000 invoices.

- **Rows:** all of them stay in the page, and the browser draws only those on screen. ⌘F finds every invoice.
- **Sorting:** runs in a worker, with the same order as before.

All 5 checks and all 188 tests pass.`)
  job.hear(request, function* () {
    yield 300
    yield* job.call({ kind: "read", target: "src/invoices/InvoiceTable.tsx" }, 0.4)
    yield* job.call({ kind: "commandExecution", text: "node checks/scroll.mjs --rows 10000" }, 0.8, "4 frames per second. A sort blocks the page for 1,240 ms.")
    yield* job.say(split)
    crew.start()
  })
  playback.seek(() => crew.agents.get("rows")!.row.get().sign === "returned" && crew.accepted("sorting"))
  playback.jump(400)
  return job.chat
}
