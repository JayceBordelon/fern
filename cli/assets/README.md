# Garden artwork

`palette.json` defines the colors for the CLI and README. Its `order` array maps numeric paint IDs to named tones. Keep the ordering stable when changing a color.

`garden.tsv.gz` contains the braille poses used by both views. To edit them, run `gzip -dc cli/assets/garden.tsv.gz > garden.tsv`. Each line has five tab-separated fields in this order.

1. Width in terminal cells
2. Height in rows
3. Growth level from 0 to 20 in steps of 5%
4. Action name
5. A JSON array of frames

Each frame is `[delay_ms, changed_rows]`. The row map uses zero-based row numbers as keys. Each row is an array of `[paint_id, text]` pairs. The first frame defines every row. Later frames only replace rows that changed.

Repack with `gzip -n -9 -c garden.tsv > cli/assets/garden.tsv.gz`. Run `cargo test garden::scene` to check dimensions, colors, timing and transitions. Cargo compresses each action separately so opening a garden only decodes the current action. The renderer schedules its next update using the frame duration.

The HTML files are the self-contained browser responses for local sign-in. The driver and worker prompts live in their respective text files. The JSON tool catalog supplies MCP tool definitions. Cargo embeds these assets in the executable.
