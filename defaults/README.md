# Defaults

These files hold the defaults that Fern ships with. The `fern` executable embeds them at build time, so an edit takes effect after the next build.

| File | What it sets | Where it is loaded |
| --- | --- | --- |
| `roles.default.json` | The built-in worker roles. Each role has a name, a purpose that `roles_list` returns, and a preamble. Fern puts the preamble at the start of the worker's prompt. | `cli/src/daemon.rs`, `cli/src/workers.rs` |

Fern reads no other role file, so changing this file changes the roles for every user after the next build. Each preamble is text that an agent receives, so review it with the same care as the files in `prompts/`.

Scalar defaults such as window lengths and the default subagent name stay in the Rust source.
