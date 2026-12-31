// The three areas of the app window, at work on the job of the page How it works.
import { NARROW, WIDE, tree } from './tree.mjs'

export const title = 'The app window: agents and chat'
// README.md and docs/app.md have the same words.
export const alt =
  'The app window. On the left, the agent tree: the Orchestrator, an agent in progress, an agent waiting for an answer from it, and a queued task with two open dependencies. On the right, the chat with the Orchestrator.'

const names = ['Orchestrator', 'Take issue #2318', 'Agents', 'Chat']

export const wide = tree(
  `
╔══════════════════════════════════╦══════════════════════════════════════════════════╗
║                                  ║                                                  ║
║ Orchestrator             working ║ › Take issue #2318                               ║
║ ├─ ◐ Migration w4    in progress ║                                                  ║
║ ├─ ◐ Search w6          asked w4 ║ ✓ Explore                                        ║
║ └─ ○ E2E test t9    after t4, t6 ║ ✓ Interface                                      ║
║                                  ║ ◐ Implement                                      ║
║                                  ║ ○ Verify                                         ║
║                                  ║                                                  ║
║                                  ║ ┌──────────────────────────────────────────────┐ ║
║                                  ║ │ › Message the Orchestrator                   │ ║
║                                  ║ └──────────────────────────────────────────────┘ ║
╚══════════════════════════════════╩══════════════════════════════════════════════════╝
  Agents                             Chat
  agent and task tree                with the Orchestrator
`,
  { ...WIDE, line: 20, columns: 87, names }
)

export const narrow = tree(
  `
╔═══════════════════╦═══════════════════════════╗
║ Orchestrator      ║ › Take issue #2318        ║
║ │ working         ║                           ║
║ ├─ ◐ Migration w4 ║ ✓ Explore                 ║
║ │    in progress  ║ ✓ Interface               ║
║ ├─ ◐ Search w6    ║ ◐ Implement               ║
║ │    asked w4     ║ ○ Verify                  ║
║ └─ ○ E2E test t9  ║                           ║
║      after t4, t6 ║ ┌───────────────────────┐ ║
║                   ║ │ Message               │ ║
║                   ║ └───────────────────────┘ ║
╚═══════════════════╩═══════════════════════════╝
  Agents              Chat
  agent and           with the
  task tree           Orchestrator
`,
  { ...NARROW, columns: 49, names }
)
