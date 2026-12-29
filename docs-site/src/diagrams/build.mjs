// Writes the diagrams to docs/diagrams in dark and light, for GitHub. The docs site draws them in the page itself.
// After editing one, run `node docs-site/src/diagrams/build.mjs` and commit the SVG files.
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { diagrams } from './index.mjs'

const root = new URL('../../../', import.meta.url)
const read = (path) => readFileSync(new URL(path, root), 'utf8')
const esc = (text) => text.replace(/[&<>]/g, (sign) => `&#${sign.charCodeAt()};`)

// A picture knows no theme, so the values of the tokens stand in it instead of their names.
const values = (css) => Object.fromEntries([...css.matchAll(/--([\w-]+): ([^;]+);/g)].map(([, name, value]) => [name, value.replaceAll('"', "'")]))
const [dark, light] = read('site/tokens.css').split(':root[data-appearance').map(values)
const themes = { dark, light: { ...dark, ...light } }

// All pictures are equally wide, so their text has one size on a page.
const PADDING = 16, WIDTH = 440
const width = Math.max(...Object.values(diagrams).map(({ narrow }) => narrow.width)) + 2 * PADDING
for (const [name, { title, alt, narrow }] of Object.entries(diagrams)) {
  const height = narrow.height + 2 * PADDING
  for (const [mode, look] of Object.entries(themes))
    writeFileSync(
      new URL(`docs/diagrams/${name}-${mode}.svg`, root),
      `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${Math.round((height * WIDTH) / width)}" viewBox="0 0 ${width} ${height}" role="img">
<title>${esc(title)}</title>
<desc>${esc(alt)}</desc>
<rect width="${width}" height="${height}" rx="6" fill="var(--window)"/>
<g transform="translate(${PADDING} ${PADDING})">${narrow.body}</g>
</svg>
`.replace(/var\(--([\w-]+)\)/g, (_, token) => look[token])
    )
}

// The pages repeat each description as the alt text of the picture.
for (const page of ['README.md', ...readdirSync(new URL('docs/', root)).filter((file) => file.endsWith('.md')).map((file) => 'docs/' + file)])
  for (const [, name, alt] of read(page).matchAll(/diagrams\/([\w-]+)-light\.svg" alt="([^"]*)"/g))
    if (alt !== diagrams[name].alt) console.warn(`${page}: change the alt text of ${name} to "${diagrams[name].alt}"`)
