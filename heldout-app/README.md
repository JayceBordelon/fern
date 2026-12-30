# Heldout preview

The window of the app as a page for the browser. A scripted job plays in it. No agent runs, and nothing leaves your computer.

It has no window of its own. Everything inside the frame comes from `desktop/app/src`, with its stores, and the scripted daemon of the app's tests answers in place of the real one. [The app](../docs/app.md) says what the window does.

## Start

Use Node 22.12 or newer. The page takes the window from `desktop/app/src`, the daemon from `desktop/tests` and the logo from `brand`, so keep these folders in one checkout.

```sh
cd heldout-app
npm ci
npm run dev
```

Open http://127.0.0.1:3022. `npm run build` checks the types and writes `dist/`, which works from any folder of a web server. `npm run preview` serves it.

`npm run check` runs the compiler and the linter, also over the window in `desktop/app`, whose packages it needs (`npm ci --prefix ../desktop/app`), and `npm test` the tests of the scripts and the screens. The other tests of the window are in `desktop/app/tests`. [STANDARDS.md](STANDARDS.md) lists the rules behind both.

## Addresses

| Address | What it shows |
|---|---|
| `#/` | Links to everything below, and to each screen in all of its states |
| `#/run` | A running job. One agent asks, one is sent back, one starts an agent of its own |
| `#/question` | A job that stands still until you answer |
| `#/returned` | Work that was sent back, with the reason |
| `#/failed` | A failed agent, and the question whether it should try again |
| `#/finished` | A finished job, with the places where its agents were done |
| `#/plain` | A chat without agents |
| `#/many` | Twelve agents, a long name and two open questions |
| `#/new` | A new chat |
| `#/welcome` | The first start, before anybody has signed in |
| `#/settings`, `#/personalization`, `#/history`, `#/connections` | The screens in the place of the chat |
| `#/viewer`, `#/output` | A file or the changes of the agents, and what a command printed |
| `#/agents` | Agents on different models, with a wide and a narrow panel, and what is left in it at the end of a long job |
| `#/waiting` | Messages that wait above the message box: edited, joined, corrected, and while nobody is signed in |
| `#/switch` | Another model takes over: the choice, the briefing, the line in the chat, a record by Heldout and a failed start |

- Search lists the other chats as earlier ones, to read.
- `#/connections?state=signed-out` shows a screen in one of its states. [The list of states](src/preview/screens/scenes.ts) is also what the tests open.
- `#/run?t=30` starts the job at second 30, and `#/run?t=30&pause` stands still there.
- The bar above the window belongs to the preview. It pauses, restarts and slows down the job.

Chrome keeps Cmd+N for itself in a normal tab. A window without tabs passes it on:

```sh
open -na "Google Chrome" --args --app=http://127.0.0.1:3022
```

## Folders

| Folder | What is in it |
|---|---|
| `src/preview` | The start page, the bar and the scripted chats |
| `src/preview/screens` | Made-up answers for each state of a screen |
| `tests` | The scripts, the addresses and every screen in its states |
| `shots` | The main states at 1440x900 in both themes |
