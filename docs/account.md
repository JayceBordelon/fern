# Your Fern account

The first `fern` on a machine signs you in to Fern with Google in your browser, lets you set the optional failure-sharing switch there, and checks that Claude Code, Codex and Antigravity are signed in. Later launches skip all of this.

## Signing in

1. Fern checks that it can reach its sign-in server. The first launch needs a network connection and stops with a clear message without one.
2. It makes a fresh PKCE pair (S256) and a random state, and registers the state with the garden daemon at `GET /auth/wait`. The CLI checks that the daemon serves the current consent notice before opening your browser.
3. Your browser opens Supabase's Google sign-in. Fern prints the link too, dim on its own line so it can be copied, and shows a spinner (on a terminal) until you finish.
4. Google and Supabase send the browser back to `http://127.0.0.1:4319/auth/callback` with a code and the state. A callback with any other state is refused. For a matching state, the daemon holds the code and serves a local page with the live garden and the Share failures toggle.
5. When you click Continue, the page posts `{ state, share_failures }` to `POST /auth/consent` on the same local daemon. Only then does the daemon hand the code and choice to the waiting CLI and switch the page to its signed-in state.
6. `fern` exchanges the code and its verifier at `/auth/v1/token?grant_type=pkce`, merges any saved default harness and model with `share_failures`, writes `PUT /v1/preferences` and saves `preferences.json` and `session.json` locally. The verifier never leaves that process.

If no sign-in arrives within five minutes, `fern` stops and you run it again. A garden daemon from an older Fern or with a different notice version is refused until stopped with `fern stop`.

## The session

`session.json` lives in Fern's [config directory](config.md), readable by you alone (mode 0600). It holds the access token, refresh token, expiry, your user id, your email and the notice version you reviewed.

- A session that has not expired passes without any network request, so a signed-in Fern works offline.
- An expired session is refreshed with `grant_type=refresh_token`. Offline, the saved session is kept as it is. If Supabase refuses the refresh, Fern signs you in again.
- `fern logout` deletes `session.json`. `fern login`, or the next `fern`, signs you in again.
- `fern pref` and `fern status` show your signed-in email and whether Share failures is on or off.

Fern never reads or writes Claude, Codex or Google credentials, the Keychain or `.claude.json`.

## Sharing failures (notice version 4)

The Share failures switch is optional and off by default. Leave it off and Fern works the same, keeping failure learning local to the running daemon.

When Share failures is on (`share_failures: true` in `preferences.json`), Fern uploads failure reports to your account so routing can avoid weak models across restarts and machines. Each failure report carries:

- Timing, harness, harness version, model, effort, role, task size and task type.
- The task prompt (gzipped), recent tool steps (`doing`, up to 4 KiB of tool names, outcomes, error codes and elapsed ms), blame (`worker` or `orchestrator`), detection trigger (`follow_up`, `retry`, `worker_failed` or `user`), failure kind and explanation (the follow-up correction, worker error or reported reason).
- For git repositories with an `origin` remote and a commit, the normalized remote URL (credentials stripped), `base_sha` and `head_sha` (the last commit or a `git stash create` snapshot pinned at `refs/fern/<id>`).
- For non-git workspaces, a gzipped copy of the worker's reply plus a diff of files changed outside git, capped at 64 KB compressed.

Failures stay in your account for 180 days and are purged on writes. Row level security limits every read, write and delete to your own rows. Turning Share failures off blocks new uploads immediately while letting you read, export or delete existing rows. To change your choice, run `fern logout`, then `fern login`. When the notice version changes, Fern asks you to sign in again in your browser to review the updated notice. The hosted tables and API routes are documented in [server/README.md](../server/README.md).

## Cloud sync

The garden daemon handles background sync. Tools never receive your account token.

- **Preferences.** `fern login`, each `fern` launch and daemon startup pull `GET /v1/preferences` and update `preferences.json` only when the local file is missing or older. Changing or clearing your default in `fern pref` or on launch pushes `PUT /v1/preferences`.
- **Failures.** At startup and on `POST /sync/pull`, the daemon loads recent failures from `GET /v1/failures` into memory for the router. When `share_failures` is on, new captures queue in SQLite and flush asynchronously to `POST /v1/failures` (202), up to 100 rows at a time, retrying with exponential backoff up to 10 minutes and flushing on shutdown. Unacknowledged rows expire after 30 days. A 403 refusal clears the local queue and pauses uploads until the choice changes.
- **Status.** `fern status` shows a Sync section with Share failures on, off or paused, the last upload time, waiting rows, local database size and any last error.

## Harness logins

`fern login`, `fern status` and the first sign-in list each harness on its default account, checked in parallel with `claude auth status --json`, `codex login status` and `agy login --status`. During `fern login` and first sign-in, Fern offers to run a signed-out harness's own login (`claude auth login`, `codex login`, `agy login`). Fern does not install harnesses:

| Harness | Install |
| --- | --- |
| Claude Code | `npm install -g @anthropic-ai/claude-code` |
| Codex | `npm install -g @openai/codex` |
| Antigravity | `brew install --cask antigravity-cli` |
