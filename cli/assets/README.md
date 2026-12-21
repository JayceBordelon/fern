# CLI assets

`palette.json` defines the colors for the CLI and README. Its `order` array maps numeric paint IDs to named tones. Keep the ordering stable when changing a color.

The HTML files are the self-contained browser responses for local sign-in. The driver and worker prompts live in their respective text files. The JSON tool catalog supplies MCP tool definitions. Cargo embeds these assets in the executable.
