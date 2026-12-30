import { readFileSync } from "node:fs"
import { expect, test } from "vitest"
import shell from "../../src-tauri/tauri.conf.json" with { type: "json" }
import { cell, line } from "../src/lib/tree"

// The docs and the website use this file too, so it has to be right by itself.
const theme = readFileSync("src/tokens.css", "utf8"), [dark = "", light = ""] = theme.split('[data-appearance="light"]')
const px = (name: string) => Number(new RegExp(`--${name}: (\\d+)px;`).exec(theme)?.[1])
const value = (colors: string, name: string) => new RegExp(`--${name}: (#[0-9a-f]{6});`).exec(colors)?.[1] ?? ""

// As WCAG counts it, from 0 for black to 1 for white.
function luminance(hex: string) {
  const [red = 0, green = 0, blue = 0] = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255).map((part) => (part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4))
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue
}

test("In both themes, text has a contrast of at least 4.5 to 1, and an edge 3 to 1", () => {
  for (const colors of [dark, light]) {
    const color = (name: string) => luminance(value(colors, name)), window = color("window")
    const contrast = (name: string) => (Math.max(color(name), window) + 0.05) / (Math.min(color(name), window) + 0.05)
    // The colors of the states also stand behind text that has the color of the window.
    expect(["text", "quiet", "accent", "accent-hover", "accent-pressed", "failed", "returned", "finished"].filter((name) => !(contrast(name) >= 4.5))).toEqual([])
    expect(contrast("edge")).toBeGreaterThanOrEqual(3)
  }
})

test("The logo has the colors of the theme", () => {
  for (const [name, colors] of Object.entries({ dark, light })) {
    const fills = [...readFileSync(`../../brand/square/name-on-${name}.svg`, "utf8").matchAll(/fill="(.*?)"/g)].map(([, fill]) => fill)
    expect(fills).toEqual(["text", "accent", "text"].map((color) => value(colors, color)))
  }
})

test("The window has the color of the page before the page is there", () => {
  expect(shell.app.windows[0]?.backgroundColor).toBe(value(dark, "window"))
})

test("The connectors stand on the grid of the small type", () => {
  // A character of Geist Mono is 0.6 of its size wide.
  expect([cell, line]).toEqual([px("small") * 6 / 10, px("small-line")])
})

test("In a contrast theme, every color is one of the system", () => {
  const [, system = ""] = readFileSync("src/base.css", "utf8").split("(forced-colors: active)")
  expect([...dark.matchAll(/--[\w-]+: (?=#|rgb\(255)/g)].filter(([name]) => !system.includes(name))).toEqual([])
})
