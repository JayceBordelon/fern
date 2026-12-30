// Writes src/signs.css, the signs of the theme, from the installed icon package. So no drawing is copied by hand, and the docs and
// the website can load the file as it is. Git ignores it, because Vite writes it whenever it starts.
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import type { Plugin } from "vite"

// One for each state of an agent, and the prompt before what the user writes.
const icons = { asks: "QuestionIcon", failed: "XIcon", returned: "ArrowLeftIcon", queued: "CircleIcon", finished: "CheckIcon", prompt: "CaretRightIcon" } as const

// `draw` comes from whoever starts Vite, because the preview in heldout-app has packages of its own.
export const signs = (draw: (icon: (typeof icons)[keyof typeof icons]) => string): Plugin => ({
  name: "signs",
  buildStart() {
    const file = new URL("src/signs.css", import.meta.url)
    const drawings = Object.entries(icons).map(([name, icon]) => `  --sign-${name}: url("data:image/svg+xml,${encodeURIComponent(draw(icon))}");\n`)
    const css = `/* Written by signs.ts from @phosphor-icons/react. */\n:root {\n${drawings.join("")}}\n`
    if (!existsSync(file) || readFileSync(file, "utf8") !== css) writeFileSync(file, css)
  },
})
