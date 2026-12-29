// How a question stays open until its one answer.
import { NARROW, WIDE, tree } from './tree.mjs'

export const title = 'The states of a question'
// docs/messages.md has the same words.
export const alt =
  'The states of a question. While it is open, the asker is waiting. If another agent has not answered after two minutes, it escalates to the Orchestrator. The first answer closes it. If the asker ends first, it closes unanswered.'

const names = ['After 2 min']

export const wide = tree(
  `
¿ Open  asker waiting                              w6: Backfill before cutover?
│ After 2 min  escalates to the Orchestrator
├─ ✓ Answered  closed by the first answer          Orchestrator: Yes
└─ ⊘ Closed  asker ended, no answer
`,
  { ...WIDE, names }
)

export const narrow = tree(
  `
¿ Open  asker waiting
│       w6: Backfill before cutover?
│ After 2 min  escalates to the Orchestrator
├─ ✓ Answered  closed by the first answer
│              Orchestrator: Yes
└─ ⊘ Closed  asker ended, no answer
`,
  { ...NARROW, names }
)
