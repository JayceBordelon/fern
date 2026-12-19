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
| macOS | `~/Library/Application Support/fern/session.json` |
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
- **Routing optimization.** Saves one evaluation per finished task so Fern can compare how often models succeed and what they cost for each kind of work. Each evaluation records the task ID, completion time, category, harness, model and pass or fail verdict. It can also include the session ID, subcategory, effort, input and output token counts and cost in US dollars. A failed task includes a reason from a fixed list. Fern never stores prompts, replies, code, files or paths in evaluations.

On is recorded with `PUT /v1/consents/{memory|traces}` under the notice version (now 2). Off is recorded with `DELETE` on the same route, which revokes an earlier yes. To change your mind, run `fern logout`, then `fern login`. When the notice changes, Fern asks you to sign in again in your browser to review the updated choices. The hosted API and what it accepts are described in [server/README.md](../server/README.md). The CLI records your choices but uploads nothing yet.

## Harness logins

`fern login`, `fern status` and the first sign-in list each harness on its default account, checked in parallel with its own status command: `claude auth status --json`, `codex login status` and `agy login --status`. Each row shows the account it is signed in as: Claude's email and plan (`max_20x` reads `Max 20x`), Antigravity's email, and for Codex only the kind of login (`via ChatGPT`), since that is all `codex login status` says. During `fern login` and the first sign-in, Fern offers to run a signed-out harness's own login (`claude auth login`, `codex login`, `agy login`). Fern does not install harnesses. For one that is missing it prints how to install it:

| Harness | Install |
| --- | --- |
| Claude Code | `npm install -g @anthropic-ai/claude-code` |
| Codex | `npm install -g @openai/codex` |
| Antigravity | `brew install --cask antigravity-cli` |
