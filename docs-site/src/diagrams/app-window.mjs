// The three areas of the app window, at work on the job of the page How it works.
import { NARROW, WIDE, tree } from './tree.mjs'

export const title = 'The app window: agents, chat and viewer'
// README.md and docs/app.md have the same words.
export const alt =
  'The app window. On the left, the agent tree: the Orchestrator, an agent in progress, an agent waiting for an answer from it, and a queued task with two open dependencies. In the middle, the chat with the Orchestrator. On the right, the viewer with a diff.'

const names = ['Orchestrator', 'Take issue #2318', 'Take issue', '#2318', 'cutover.ts', '+ check(rows)', '+ route(id)', '+ check()', '+ route()', 'Agents', 'Chat', 'Viewer']

export const wide = tree(
  `
╔══════════════════════════════════╦════════════════════════════════╦═════════════════╗
║                                  ║                                ║                 ║
║ Orchestrator             working ║ › Take issue #2318             ║ cutover.ts      ║
║ ├─ ◐ Migration w4    in progress ║                                ║                 ║
║ ├─ ◐ Search w6          asked w4 ║ ✓ Explore                      ║   replay(log)   ║
║ └─ ○ E2E test t9    after t4, t6 ║ ✓ Interface                    ║ - route(id)     ║
║                                  ║ ◐ Implement                    ║ + check(rows)   ║
║                                  ║ ○ Verify                       ║ + route(id)     ║
║                                  ║                                ║                 ║
║                                  ║ ┌────────────────────────────┐ ║                 ║
║                                  ║ │ › Message the Orchestrator │ ║                 ║
║                                  ║ └────────────────────────────┘ ║                 ║
╚══════════════════════════════════╩════════════════════════════════╩═════════════════╝
  Agents                             Chat                             Viewer
  agent and task tree                with the Orchestrator            diffs and files
`,
  { ...WIDE, line: 20, columns: 87, names }
)

export const narrow = tree(
  `
╔═══════════════════╦══════════════╦════════════╗
║ Orchestrator      ║ › Take issue ║ cutover.ts ║
║ │ working         ║   #2318      ║            ║
║ ├─ ◐ Migration w4 ║              ║   replay() ║
║ │    in progress  ║ ✓ Explore    ║ - route()  ║
║ ├─ ◐ Search w6    ║ ✓ Interface  ║ + check()  ║
║ │    asked w4     ║ ◐ Implement  ║ + route()  ║
║ └─ ○ E2E test t9  ║ ○ Verify     ║            ║
║      after t4, t6 ║ ┌──────────┐ ║            ║
║                   ║ │ Message  │ ║            ║
║                   ║ └──────────┘ ║            ║
╚═══════════════════╩══════════════╩════════════╝
  Agents              Chat           Viewer
  agent and           with the       diffs and
  task tree           Orchestrator   files
`,
  { ...NARROW, columns: 49, names }
)
