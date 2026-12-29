// Adapts repo docs/*.md for Starlight while keeping them valid standalone Markdown on GitHub.
import { narrow, wide } from '../diagrams/task-lifecycle.mjs'
import { ROOT_PAGES } from './root-pages.mjs'

const REPO_BLOB = 'https://github.com/JayceBordelon/fern/blob/main/'

// Diagrams use <picture> so GitHub can follow the color scheme.
const PICTURE =
  /^<picture>\s*<source media="\(prefers-color-scheme: dark\)" srcset="([^"]+)">\s*<img src="([^"]+)" alt="([^"]+)"(?: width="\d+")?>\s*<\/picture>$/

function walk(node, visit) {
  visit(node)
  if (Array.isArray(node.children)) {
    for (const child of node.children) walk(child, visit)
  }
}

// Starlight has its own theme toggle, so keep both images and hide one with its classes.
function themedImages(node) {
  const match = node.value.trim().match(PICTURE)
  if (!match) throw new Error(`Unsupported picture markup: ${node.value}`)
  const [, dark, light, alt] = match
  // A drawing in the page itself takes its colors and fonts, and has a second one for a narrow column.
  if (dark.includes('task-lifecycle')) {
    const drawings = [wide, narrow].map(({ width, height, body }) => `<svg viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" aria-hidden="true">${body}</svg>`)
    node.value = `<div class="drawing" role="img" aria-label="${alt}">${drawings.join('')}</div>`
    return
  }
  const image = (url, className) => ({
    type: 'image',
    url,
    alt,
    data: { hProperties: { class: className } },
  })
  node.type = 'paragraph'
  node.children = [image(dark, 'light:sl-hidden'), image(light, 'dark:sl-hidden')]
  delete node.value
}

// A narrow column would otherwise break a flag between its dashes.
function keepFlagsWhole(node) {
  if (!/(^|\s)-/.test(node.value)) return
  node.data = {
    hChildren: node.value.split(/(\s+)/).map((part) => {
      const text = { type: 'text', value: part }
      if (!part.startsWith('-')) return text
      return { type: 'element', tagName: 'span', properties: { className: ['flag'] }, children: [text] }
    }),
  }
}

export function remarkFernDocs() {
  return (tree) => {
    if (Array.isArray(tree.children)) {
      const firstH1 = tree.children.findIndex(
        (node) => node.type === 'heading' && node.depth === 1
      )
      if (firstH1 !== -1) tree.children.splice(firstH1, 1)
    }

    walk(tree, (node) => {
      if (node.type === 'html' && node.value.startsWith('<picture')) themedImages(node)
      if (node.type === 'inlineCode') keepFlagsWhole(node)
      if (node.type !== 'link' || typeof node.url !== 'string') return
      const url = node.url
      if (/^(?:[a-z]+:|#|\/)/i.test(url)) return

      const hashIndex = url.indexOf('#')
      const pathPart = hashIndex === -1 ? url : url.slice(0, hashIndex)
      const hash = hashIndex === -1 ? '' : url.slice(hashIndex)

      if (pathPart.startsWith('../')) {
        node.url = REPO_BLOB + pathPart.slice(3) + hash
        return
      }

      const clean = pathPart.replace(/^\.\//, '')
      if (clean.endsWith('.md')) {
        const slug = clean.slice(0, -3)
        node.url = slug === 'index' ? `/docs/${hash}` : ROOT_PAGES.includes(slug) ? `/${slug}${hash}` : `/docs/${slug}/${hash}`
      }
    })
  }
}
