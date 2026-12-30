# Defaults

`roles.default.json` holds the built-in worker roles. Each has a name, the purpose `roles_list` returns and a preamble that starts the worker's prompt.

- `heldout` embeds it at build time, and reads no other role file.
- Preambles are agent instructions, so review them like the files in [prompts](../prompts/README.md).
- Other defaults, such as time windows and limits, live in the Rust source.
