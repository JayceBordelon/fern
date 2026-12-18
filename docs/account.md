# Your Fern account

The first `fern` on a machine signs you in to Fern with Google before any harness runs. It asks two questions about your data and checks that Claude Code, Codex and Antigravity are signed in. Later launches skip all of this.

## Signing in

1. Fern checks that it can reach its sign-in server. The first launch needs a network connection and stops with a clear message without one.
2. It makes a fresh PKCE pair (S256) and a random state, and registers the state with the garden daemon at `GET /auth/wait`.
3. Your browser opens Supabase's Google sign-in. Fern prints the link too, dim on its own line so it can be copied, and shows a spinner (on a terminal) until you finish.
4. Google and Supabase send the browser back to `http://127.0.0.1:4319/auth/callback` with a code and the state. The daemon hands the code only to the `fern` process waiting on that state and shows a short page saying you can return to the terminal. A callback with any other state is refused.
5. `fern` exchanges the code and its verifier at `/auth/v1/token?grant_type=pkce`. The verifier never leaves that process.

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

After you sign in, Fern explains two separate choices and asks about each. Both are free and both stay off unless you say yes. You can say no to both and use Fern just the same.

- **Memory sync.** Keeps what Fern learns about how you work in your account, so every machine you sign in on has it.
- **Trace sharing.** Shares usage counts for research on how coding agents work: harness, model and effort, tools called, token counts, durations and outcomes. Never your prompts, replies, code, files or paths.

A yes is recorded with `PUT /v1/consents/{memory|traces}` under the notice version (now 1). A no is recorded with `DELETE` on the same route, which revokes an earlier yes. To change your mind, run `fern logout`, then `fern login`, and answer again. When the notice changes, Fern asks again under the new version. The hosted API and what it accepts are described in [server/README.md](../server/README.md). The CLI records your choices but uploads nothing yet.

## Harness logins

`fern login`, `fern status` and the first sign-in list each harness on its default account, checked in parallel with its own status command: `claude auth status --json`, `codex login status` and `agy login --status`. Each row shows the account it is signed in as: Claude's email and plan (`max_20x` reads `Max 20x`), Antigravity's email, and for Codex only the kind of login (`via ChatGPT`), since that is all `codex login status` says. During `fern login` and the first sign-in, Fern offers to run a signed-out harness's own login (`claude auth login`, `codex login`, `agy login`). Fern does not install harnesses. For one that is missing it prints how to install it:

| Harness | Install |
| --- | --- |
| Claude Code | `npm install -g @anthropic-ai/claude-code` |
| Codex | `npm install -g @openai/codex` |
| Antigravity | `brew install --cask antigravity-cli` |
