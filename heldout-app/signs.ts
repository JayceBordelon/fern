// Writes src/signs.css, the signs of the theme, from the installed icon package. So no drawing is copied by hand, and the docs and
// the website can load the file as it is. Git ignores it, because Vite writes it whenever it starts.
import { ArrowLeftIcon, CaretRightIcon, CheckIcon, CircleIcon, QuestionIcon, XIcon } from "@phosphor-icons/react/ssr"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Plugin } from "vite"

// One for each state of an agent, and the prompt before what the user writes.
const icons = { asks: QuestionIcon, failed: XIcon, returned: ArrowLeftIcon, queued: CircleIcon, finished: CheckIcon, prompt: CaretRightIcon }

export const signs = (): Plugin => ({
  name: "signs",
  buildStart() {
    const file = new URL("src/signs.css", import.meta.url), drawings = Object.entries(icons).map(([name, icon]) =>
      `  --sign-${name}: url("data:image/svg+xml,${encodeURIComponent(renderToStaticMarkup(createElement(icon, { weight: "bold" })))}");\n`)
    const css = `/* Written by signs.ts from @phosphor-icons/react. */\n:root {\n${drawings.join("")}}\n`
    if (!existsSync(file) || readFileSync(file, "utf8") !== css) writeFileSync(file, css)
  },
})
