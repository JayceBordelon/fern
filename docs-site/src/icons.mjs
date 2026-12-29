// The icons of the pages. They come from Phosphor Icons, the package of the app, while the pages are built.
import { ArrowLeftIcon, CaretRightIcon, CheckIcon, CircleIcon, QuestionIcon, XIcon } from '@phosphor-icons/react/ssr'
import { copyFileSync, cpSync, readFileSync, writeFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

export const draw = (icon, props) => renderToStaticMarkup(createElement(icon, { 'aria-hidden': true, ...props }))

// The signs of the app: one for each state of an agent, and the prompt before what the user writes. site/tokens.css loads them.
const signs = { asks: QuestionIcon, failed: XIcon, returned: ArrowLeftIcon, queued: CircleIcon, finished: CheckIcon, prompt: CaretRightIcon }

// The pages in site/ are plain files, so the signs and the logo stand beside them.
export function writeSigns(site) {
  const lines = Object.entries(signs).map(([name, icon]) => `  --sign-${name}: url("data:image/svg+xml,${encodeURIComponent(draw(icon, { weight: 'bold' }))}");\n`)
  writeFileSync(new URL('signs.css', site), `/* Written by docs-site/src/icons.mjs from @phosphor-icons/react. */\n:root {\n${lines.join('')}}\n`)
}

const logo = new URL('../../brand/square/', import.meta.url)

export function copyLogo(site) {
  cpSync(logo, new URL('brand/', site), { recursive: true })
  copyFileSync(new URL('link-preview.png', logo), new URL('og.png', site))
}

// The dev server of the docs does not know site/, so this Vite plugin gives it the icons for the tab and the home screen.
export const iconsInDev = {
  name: 'icons-in-dev',
  enforce: 'post',
  // They come first, because Astro answers every address outside of /docs itself.
  configureServer: ({ middlewares }) => () => {
    for (const [name, type] of [['tab-icon.svg', 'image/svg+xml'], ['app-icon.png', 'image/png']]) {
      const handle = (_, response) => response.writeHead(200, { 'content-type': type }).end(readFileSync(new URL(name, logo)))
      middlewares.stack.unshift({ route: `/brand/${name}`, handle })
    }
  },
}
