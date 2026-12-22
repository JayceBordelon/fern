# Fern design

## Terminal colors

Use [the shared palette](cli/assets/palette.json) for all colors. Keep the order of the numeric paint IDs stable. The CLI uses true color where supported and the fixed 256-color entries elsewhere.

`NO_COLOR` disables color. For redirected output, `FORCE_COLOR` can enable color. Set `FERN_TRUECOLOR` to `1` or `0` to override detection from `COLORTERM`, `TERM_PROGRAM` and `TERM`.

## Plan usage

The [terminal renderer](cli/src/commands.rs) keeps percentages readable when the terminal is narrow. Measure display cells, including wide characters. Fill each bar with `⠶` for a full cell and `⠖` for a half cell. Use `⠒` in moss for the remaining track. Reserve a visible step for any nonzero use and leave the last step open until usage reaches 100%.

| Reported usage | Tone |
| --- | --- |
| Below 60% | frond |
| 60% to 74% | secondary |
| 75% to 89% | crozier |
| 90% and above | ember |

## Worker colors

Keep the eight crew colors distinguishable from one another and from accent colors. Always show worker identity in text. The [contrast tests](cli/tests/contrast.rs) check the following thresholds.

- Minimum contrast against the background is 6 to 1 in true color and 5.5 to 1 in 256 colors.
- Minimum CIEDE2000 distance between workers is 13 in both modes. In true color the first four colors need a distance of 20 from each other, and all eight need a distance of 14 from frond, sprout, buddy, ember and crozier.

## Glyph tiers

Checked against Geist Mono, Menlo and Apple Symbols. Ghostty draws box drawing and braille itself, one cell each.

| Tier | Glyphs | Rule |
| --- | --- | --- |
| Safe | ASCII, `─ │ ├ └ ┬ ┴ ╶ ╭ ╮ ╰ ╯ ╱ ╲`, `▎`, all braille, `· • °` | Use freely. Box drawing joins rows above and below, so use it only where a joined line is meant. |
| Low risk | `✓ ✗ ↑ ↓`, other one-cell Menlo glyphs | Marks only. |
| Banned | `⁂ ※ ⁘ ∴ ⁖ ⁙ ⋮ ⌇ ⟲ ⟳ ∿ ‿ ⁕ ⅄` | Apple Symbols only, spills into the next cell. |
| Banned | `꩜ ൭ ᘓ ꓷ ୧ ⸙ ⸝ ⸜ ⸸ ⸰` | In none of the fonts. |
| Banned | `☘` and any glyph with an emoji form | Width and color vary by terminal. |
| Banned | `█ ▀ ▄ ░ ■`, heavy rules | The old heavy block look. |

## Artwork

[The brand exporter](assets/src/build_brand.py) generates the mark and wordmarks from the shared palette. The README shows a simulated Desktop session. Keep its alternative text in sync with the screenshot.
