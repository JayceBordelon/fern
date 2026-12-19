# Your Fern account

The first `fern` on a machine signs you in to Fern with Google in your browser, lets you set two optional data choices there, and checks that Claude Code, Codex and Antigravity are signed in. Later launches skip all of this.

## Signing in

1. Fern checks that it can reach its sign-in server. The first launch needs a network connection and stops with a clear message without one.
2. It makes a fresh PKCE pair (S256) and a random state, and registers the state with the garden daemon at `GET /auth/wait`.
3. Your browser opens Supabase's Google sign-in. Fern prints the link too, dim on its own line so it can be copied, and shows a spinner (on a terminal) until you finish.
4. Google and Supabase send the browser back to `http://127.0.0.1:4319/auth/callback` with a code and the state. A callback with any other state is refused. For a matching state, the daemon holds the code and serves a local page with the live garden and your two optional data choices.
5. When you click Continue, the page posts the state and both choices to `POST /auth/consent` on the same local daemon. Only then does the daemon hand the code and choices to the waiting CLI and switch the page to its signed-in state.
6. `fern` exchanges the code and its verifier at `/auth/v1/token?grant_type=pkce`, records both choices and prints a summary. The verifier never leaves that process.

If no sign-in arrives within five minutes, `fern` stops and you run it again. A garden daemon from an older Fern has no callback route, so Fern asks you to stop it with `fern stop` first.

## The session

The session is one file, `session.json`, in Fern's config dir (beside `roles.json`), readable by you alone (mode 0600). It holds the access token, refresh token, expiry, your user id, your email and your consent choices.

| OS | Path |
| --- | --- |
| macOS | `$XDG_CONFIG_HOME/fern/session.json` when set, else `~/Library/Application Support/fern/session.json` |
| Linux | `$XDG_CONFIG_HOME/fern/session.json`, else `~/.config/fern/session.json` |
| Windows | `%APPDATA%\fern\session.json` |

`FERN_HOME` overrides it.

- A session that has not expired passes without any network request, so a signed-in Fern works offline.
- An expired session is refreshed with `grant_type=refresh_token`. Offline, the saved session is kept as it is. If Supabase refuses the refresh, Fern signs you in again.
- `fern logout` deletes the file. `fern login`, or the next `fern`, signs you in again.
- `fern pref` and `fern status` show your signed-in email and both consent choices.

Fern never reads or writes Claude, Codex or Google credentials, the Keychain or `.claude.json`.

## Your two choices

On the sign-in page, Fern shows two separate switches, both free and off by default. With them on, Fern learns what you like and which models get your work right, so it makes fewer mistakes and spends less over time. Leave both off and Fern works just the same.

- **Personalization.** Saves your preferences, like how you want code written and which tools you reach for, to your account. Every session on every machine starts out knowing them.
- **Routing optimization.** Lets Fern compare how often models succeed and what they cost for each kind of work. The hosted store takes one evaluation per finished task: the task ID, completion time, category, harness, model and pass or fail verdict, plus optionally the session ID, subcategory, effort, input and output token counts and cost in US dollars. A failed task includes a reason from a fixed list. Evaluations never hold prompts, replies, code, files or paths. Today Fern's uploader sends only the metadata-only trace events described under Cloud sync. It does not send evaluations yet, and routing does not read them yet.

On is recorded with `PUT /v1/consents/{memory|traces}` under the notice version (now 2). Off is recorded with `DELETE` on the same route, which revokes an earlier yes. To change your mind, run `fern logout`, then `fern login`. When the notice changes, Fern asks you to sign in again in your browser to review the updated choices. The hosted API and what it accepts are described in [server/README.md](../server/README.md).

## Cloud sync

All cloud sync runs through one asynchronous uploader inside the garden daemon. No agent, hook, MCP tool or CLI command talks to the hosted data routes directly.

- **Routing optimization (`traces`).** When on, each stored event is queued in a local outbox table with only allowlisted metadata (ids, harness, role, model, effort, tool name, outcome, token counts and duration, never prompts, replies, code, files, paths or titles). The daemon sends gzipped batches to `POST /v1/events` every 60 seconds, when 200 rows are waiting, or once on shutdown. Each batch keeps a stable id across retries for idempotency. Network failures and 5xx responses use exponential backoff capped at 10 minutes, 429 honors `Retry-After`, 401 refreshes the session once, 403 stops queueing until consent changes, and invalid rows are dropped and logged.
- **Personalization (`memory`).** When on, the daemon watches the active Claude Code project auto-memory directory (`~/.claude/projects/<project>/memory/`, learned from what Claude Code reports in hooks and launch `cwd`). Each `.md` file maps to one stable lowercase UUID v5 derived from its relative path so edits update the same row in place. Bursts are debounced by 3 seconds, unchanged content hashes send nothing, and a delete plus create with a matching content hash in the same debounce window updates the original row id instead of creating a duplicate. Only sync hashes and revisions are stored in SQLite.
- **Pull on sign-in.** `fern login`, each `fern` launch and daemon startup (when signed in with Personalization on) ask the daemon to fetch `GET /v1/memories` and write missing or older `.md` files into the project memory directory. Newer local files are never overwritten, and nothing else is regenerated. Claude Code reads `MEMORY.md` and individual files natively.
- **Clearing local data.** Trace outbox rows are deleted as soon as the server acknowledges their batch, and any still waiting after 30 days are dropped. Local event history in `fern.db` is kept only for the live garden: events and finished runs older than 24 hours are pruned hourly with incremental vacuum and WAL truncation so the database never grows without bound.
- **Status and turning sync off.** `fern status` shows a Sync section with each purpose on, off or paused (the server refused it), the last successful upload, waiting rows, local db size and any last error. To turn either purpose off, run `fern logout` and then `fern login` with that switch off. The daemon re-reads `session.json` on each flush so consent changes apply without a restart.

## Harness logins

`fern login`, `fern status` and the first sign-in list each harness on its default account, checked in parallel with its own status command: `claude auth status --json`, `codex login status` and `agy login --status`. Each row shows the account it is signed in as: Claude's email and plan (`max_20x` reads `Max 20x`), Antigravity's email, and for Codex only the kind of login (`via ChatGPT`), since that is all `codex login status` says. During `fern login` and the first sign-in, Fern offers to run a signed-out harness's own login (`claude auth login`, `codex login`, `agy login`). Fern does not install harnesses. For one that is missing it prints how to install it:

| Harness | Install |
| --- | --- |
| Claude Code | `npm install -g @anthropic-ai/claude-code` |
| Codex | `npm install -g @openai/codex` |
| Antigravity | `brew install --cask antigravity-cli` |
