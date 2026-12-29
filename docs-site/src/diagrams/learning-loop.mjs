// What a failure and a correction change the next time.
import { NARROW, WIDE, tree } from './tree.mjs'

export const title = 'How Heldout uses failures and corrections'
// docs/learning.md has the same words.
export const alt =
  'How Heldout learns. When a task fails or is retried, Heldout records the cause, the model or the prompt. The Orchestrator sees it the next time it picks a model. When you make the same correction on two days, Heldout suggests a note. Once saved, Heldout recalls it as you type.'

const names = ['You correct it', 'Next pick', 'Recall note']

export const wide = tree(
  `
This time                                                   Next time
✕ A task fails  or is retried ── cause: model or prompt ──▶ Next pick  by Orchestrator
› You correct it  on two days ── saved note ──────────────▶ Recall note  as you type
  use pnpm, not npm                                         use pnpm
`,
  { ...WIDE, names }
)

export const narrow = tree(
  `
This time  ✕ A task fails  or is retried
           │ cause: model or prompt
Next time  ▼ Next pick  by Orchestrator

This time  › You correct it  on two days
           │ use pnpm, not npm
           │ saved note
Next time  ▼ Recall note  as you type
             use pnpm
`,
  { ...NARROW, names }
)
