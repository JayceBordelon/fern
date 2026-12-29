// How one task moves between states. The wide drawing fills the text column of the docs, the narrow one fits a phone.
import { tree } from './tree.mjs'

export const title = 'The states of a task'
// docs/multi-model.md has the same words.
export const alt =
  'The states of a task. It is queued until an agent claims it, then in progress. It ends done, failed or cancelled with task_cancel. A done task is accepted once every criterion passes. A follow-up with worker_send moves a done or failed task back to in progress, and task_retry moves a failed task, or a done one that failed a criterion or was reported with report_failure, back to queued. Both also take a task that a restart interrupted.'

export const wide = tree(
  `
○ Queued  until an agent claims it ◀───── task_retry, new agent ─────────────────────┐
└─ ◐ In progress ◀─────────────────────── worker_send, same agent ───────────────────┤
   ├─ ● Done ──────────────────────────── needs more work ───────────────────────────┤
   │  └─ ✓ Accepted  once every criterion passes                                     │
   ├─ ✕ Failed ──────────────────────────────────────────────────────────────────────┤
   └─ ⊘ Cancelled  with task_cancel ───── after a restart ───────────────────────────┘
`,
  { size: 13, line: 28 }
)

export const narrow = tree(
  `
○ Queued ◀─ task_retry, new agent ─────────────┐
│ until an agent claims it                     │
└─ ◐ In progress ◀─ worker_send, same agent ───┤
   ├─ ● Done ────── needs more work ───────────┤
   │  └─ ✓ Accepted                            │
   │       once every criterion passes         │
   ├─ ✕ Failed ────────────────────────────────┤
   └─ ⊘ Cancelled ─ after a restart ───────────┘
        with task_cancel
`,
  { size: 12, line: 20 }
)
