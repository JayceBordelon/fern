---
title: Your Fern account
description: Google sign-in, local session storage, optional data choices, cloud sync and harness logins.
---

# Your Fern account

The first `fern` on a machine signs you in to Fern with Google in your browser, lets you set two optional data choices there, and checks that Claude Code, Codex and Antigravity are signed in. Later launches skip all of this.

## Signing in

1. Fern checks that it can reach its sign-in server. The first launch needs a network connection and stops with a clear message without one.
2. It makes a fresh PKCE pair (S256) and a random state, and registers the state with the garden daemon at `GET /auth/wait`. The CLI checks that the daemon serves the current consent notice before opening your browser.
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

Both switches are optional and off by default. The garden works with both off. Each grant records your account ID, the purpose, the notice version and when you granted it. Turning a switch off adds a revocation time to an active grant. It stops sync for that purpose. You can still export past records. Deleting your account removes them.

- **Personalization** (`memory`) saves Claude Code auto-memory files from the active project. Each record holds your account ID, a stable memory ID, the file name (up to 200 characters), a kind (`lesson` or `preference`), the first 2,000 characters of the file as the instruction, a revision, an update time and a deletion time if deleted. This includes the contents of `MEMORY.md` and any private details you put in memory files. File names must be unique among your live memories. The directory path stays local.
- **Routing optimization** (`traces`) saves one evaluation when the main driver calls `task_verdict` for a worker or its own run. A correction replaces that task's evaluation. Each record holds your account ID, a stable task ID, the verdict time, category, harness, model, effort and estimated cost in US dollars when known, and a pass or fail verdict. A failure must have one reason from `wrong_result`, `incomplete`, `broke_something`, `too_slow`, `too_costly` or `other`.

For **failed tasks only**, Routing optimization also saves the harness version when known and up to 4 KiB of the latest steps in order. Each step records the time since the task started, the kind of step, tool name, outcome, error code and input and output token counts. The server records the step and retry counts and when the trace was saved. A correction to pass removes it. The next evaluation upload purges traces older than 180 days.

Fern combines results from all users who opt in and analyzes them without identities to find which models fail at which tasks. Turning Routing optimization off takes your results out of this analysis. Routing optimization never sends task content, prompts, replies, code, files, paths, tool arguments, tool output, titles or raw run and session IDs.

Fern estimates cost from the task's local input and output token counts at the catalog rates for each request. Costs can differ from your bill. The driver can read your own results with `routing_profile`. Automatic model selection still uses the local catalog and plan availability.

On is recorded with `PUT /v1/consents/{memory|traces}` under notice version 3. Off is recorded with `DELETE` on the same route, which revokes an earlier yes. To change your mind, run `fern logout`, then `fern login`. When the notice changes, Fern asks you to sign in again in your browser to review the updated choices. Earlier notices do not authorize failure traces or shared analysis. The hosted API and what it accepts are described in [server/README.md](../server/README.md).

## Cloud sync

The garden daemon handles all memory and evaluation transfers. Tools never receive your account token.

- **Evaluations.** The daemon keeps one pending verdict per account and task in SQLite. It sends up to 100 at a time to `POST /v1/evaluations` every 60 seconds, at 100 waiting tasks or on shutdown. Retries keep the same task IDs. Network and server failures back off for up to 10 minutes. A consent refusal clears pending verdicts for that account and pauses uploads until consent changes.
- **Memory files.** The daemon watches `~/.claude/projects/<project>/memory/` for nonempty Markdown files. It waits three seconds after changes, skips unchanged content and keeps the same ID for a rename with matching content in that window. Local sync records hold IDs, relative paths, hashes, revisions and sync times. A deletion replaces the hosted instruction with `-`. The next memory write for your account purges deletion records older than 30 days.
- **Pull on sign-in.** With Personalization on, `fern login`, each `fern` launch and daemon startup ask the daemon to fetch `GET /v1/memories` and write missing or older files into the project memory directory. Newer local files are left alone.
- **Local retention.** The daemon removes acknowledged evaluations from the queue and drops unsent rows after 30 days. It prunes garden events older than 24 hours every hour.
- **Status and turning sync off.** `fern status` shows a Sync section with each purpose on, off or paused (the server refused it), the last successful upload, waiting rows, local db size and any last error. To turn either purpose off, run `fern logout` and then `fern login` with that switch off. The daemon re-reads `session.json` on each flush so consent changes apply without a restart.

## Harness logins

`fern login`, `fern status` and the first sign-in list each harness on its default account, checked in parallel with its own status command: `claude auth status --json`, `codex login status` and `agy login --status`. Each row shows the account it is signed in as: Claude's email and plan (`max_20x` reads `Max 20x`), Antigravity's email, and for Codex only the kind of login (`via ChatGPT`), since that is all `codex login status` says. During `fern login` and the first sign-in, Fern offers to run a signed-out harness's own login (`claude auth login`, `codex login`, `agy login`). Fern does not install harnesses. For one that is missing it prints how to install it:

| Harness | Install |
| --- | --- |
| Claude Code | `npm install -g @anthropic-ai/claude-code` |
| Codex | `npm install -g @openai/codex` |
| Antigravity | `brew install --cask antigravity-cli` |
