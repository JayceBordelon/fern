# Heldout preview

The main window of Heldout as a page for the browser. A scripted job plays in it. No agent runs, and nothing leaves your computer.

The window is one chat with the Orchestrator. While agents run, a panel on its left shows each one with its state, what it does right now and whom it waits for. A window narrower than 832 px has one line for all of them instead, at the top of the chat. They are there to be watched, and nothing opens them. A question that only you can answer stands above the message box.

The number on Search counts the other chats that wait for you.

The window is dark whatever the system says. Search offers the light appearance.

## Start

Use Node 22.12 or newer. The page takes state and logic from `desktop/app/src` and the logo from `brand`, so keep these folders in one checkout.

```sh
cd heldout-app
npm ci
npm run dev
```

Open http://127.0.0.1:3022. `npm run build` checks the types and writes `dist/`, which works from any folder of a web server. `npm run preview` serves it.

`npm run check` runs the compiler and the linter, and `npm test` the tests. [STANDARDS.md](STANDARDS.md) lists the rules behind both.

## Addresses

| Address | What it shows |
|---|---|
| `#/run` | A running job. One agent asks, one is sent back, one starts an agent of its own |
| `#/question` | A job that stands still until you answer |
| `#/returned` | Work that was sent back, with the reason |
| `#/failed` | A failed agent, and the question whether it should try again |
| `#/finished` | A finished job, with the places where its agents were done |
| `#/plain` | A chat without agents |
| `#/many` | Twelve agents, a long name and two open questions |
| `#/new` | A new chat |

- `#/run?t=30` starts the job at second 30, and `#/run?t=30&pause` stands still there.
- The bar above the window belongs to the preview. It pauses, restarts and slows down the job.

## Keys

| Key | What it does |
|---|---|
| Cmd+K | Finds chats and actions |
| Cmd+N | New chat |
| Escape | One step back, then stops a reply |
| Enter, Shift+Enter | Sends, makes a new line |

Outside of macOS, Ctrl takes the place of Cmd.

Chrome keeps Cmd+N for itself in a normal tab. A window without tabs passes it on:

```sh
open -na "Google Chrome" --args --app=http://127.0.0.1:3022
```

## Folders

| Folder | What is in it |
|---|---|
| `src/window`, `src/palette`, `src/parts` | The interface |
| `src/state`, `src/lib` | What it needs beyond the stores of `desktop/app` |
| `src/tokens.css` | The theme: every color, type size, space, corner and sign under one name |
| `signs.ts` | Writes the signs to `src/signs.css` from the installed Phosphor icons, whenever Vite starts |
| `src/preview` | The bar and the scripted chats. They stay behind when the interface moves into the app |
| `tests` | What can break without being seen |
| `shots` | The main states at 1440x900 in both themes |

The app needs two things for this window: `titleBarStyle` set to `Overlay` in its Tauri config, and a drag region on the bar at the top.
