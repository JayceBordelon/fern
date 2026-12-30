// Adapts repo docs/*.md for Starlight while keeping them valid standalone Markdown on GitHub.
import { diagrams } from '../diagrams/index.mjs'
import { ROOT_PAGES } from './root-pages.mjs'

const REPO_BLOB = 'https://github.com/JayceBordelon/heldout/blob/main/'

// Diagrams use <picture> so GitHub can follow the color scheme.
const PICTURE =
  /^<picture>\s*<source media="\(prefers-color-scheme: dark\)" srcset="diagrams\/([\w-]+)-dark\.svg">\s*<img src="diagrams\/\1-light\.svg" alt="([^"]+)" width="\d+">\s*<\/picture>$/

function walk(node, visit) {
  visit(node)
  if (Array.isArray(node.children)) {
    for (const child of node.children) walk(child, visit)
  }
}

// A drawing in the page itself takes its colors and fonts, and has a second one for a narrow column.
function drawing(node) {
  const [, name, alt] = node.value.trim().match(PICTURE) ?? []
  if (!diagrams[name]) throw new Error(`Unsupported picture markup: ${node.value}`)
  const { wide, narrow } = diagrams[name]
  const drawings = [wide, narrow].map(({ width, height, body }) => `<svg viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" aria-hidden="true">${body}</svg>`)
  node.value = `<div class="drawing" role="img" aria-label="${alt}">${drawings.join('')}</div>`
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

const textOf = (node) => node.value ?? node.children.map(textOf).join('')

// On a narrow page the cells of a row stand below each other, each beside the heading of its column.
function labelCells({ children: [head, ...rows] }) {
  if (head.children.length < 3) return
  const labels = head.children.map(textOf)
  for (const { children } of rows) {
    for (const [i, cell] of children.entries()) cell.data = { hProperties: { 'data-label': labels[i] } }
  }
}

export function remarkHeldoutDocs() {
  return (tree) => {
    if (Array.isArray(tree.children)) {
      const firstH1 = tree.children.findIndex(
        (node) => node.type === 'heading' && node.depth === 1
      )
      if (firstH1 !== -1) tree.children.splice(firstH1, 1)
    }

    walk(tree, (node) => {
      if (node.type === 'html' && node.value.startsWith('<picture')) drawing(node)
      if (node.type === 'inlineCode') keepFlagsWhole(node)
      if (node.type === 'table') labelCells(node)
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
