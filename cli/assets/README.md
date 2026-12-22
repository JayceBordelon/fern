# CLI assets

`palette.json` defines the colors for the CLI and README. Its `order` array maps numeric paint IDs to named tones. Keep the ordering stable when changing a color.

The HTML files are the self-contained browser responses for local sign-in. The agent prompts, the MCP tool catalog and the model guide live in the top-level `prompts/` directory. Cargo embeds these assets in the executable.
