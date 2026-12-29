// What a failure and a correction change the next time.
import { NARROW, WIDE, tree } from './tree.mjs'

export const title = 'How Heldout uses failures and corrections'
// docs/learning.md has the same words.
export const alt =
  'How Heldout learns. When a task fails or is retried, Heldout records the cause. The Orchestrator sees an agent\'s own mistake the next time it picks a model, but a bad brief only shows in Failure history. When you make the same correction on two days, Heldout suggests a note. Once saved, Heldout recalls it as you type.'

const names = ['You correct it', 'Next pick', 'Recall note']

export const wide = tree(
  `
This time                                                   Next time
✕ A task fails  or is retried ── agent's mistake ─────────▶ Next pick  by Orchestrator
└─ bad brief  only in Failure history
› You correct it  on two days ── saved note ──────────────▶ Recall note  as you type
  use pnpm, not npm                                         use pnpm
`,
  { ...WIDE, names }
)

export const narrow = tree(
  `
This time  ✕ A task fails  or is retried
           ├─ bad brief  only in Failure history
           │ agent's mistake
Next time  ▼ Next pick  by Orchestrator

This time  › You correct it  on two days
           │ use pnpm, not npm
           │ saved note
Next time  ▼ Recall note  as you type
             use pnpm
`,
  { ...NARROW, names }
)
