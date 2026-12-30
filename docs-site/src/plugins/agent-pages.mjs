// Writes what coding agents read instead of HTML: each docs page as Markdown, /llms.txt and the home page as Markdown.
import { readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { ROOT_PAGES } from './root-pages.mjs'

const SITE = 'https://heldout.app'
const REPO_BLOB = 'https://github.com/JayceBordelon/heldout/blob/main/'

// The link rules of remark-heldout-docs.mjs, with full addresses because these copies are read on their own.
function absolute(url) {
  if (/^(?:[a-z]+:|#)/i.test(url)) return url
  if (url.startsWith('/')) return SITE + url
  if (url.startsWith('../')) return REPO_BLOB + url.slice(3)
  const path = url.replace(/^\.\//, '')
  if (!/\.md(#|$)/.test(path)) return `${REPO_BLOB}docs/${path}`
  return ROOT_PAGES.includes(path.replace(/\.md.*/, '')) ? `${SITE}/${path}` : `${SITE}/docs/${path}`
}

const DOCS = new URL('../../../docs/', import.meta.url)

function read(slug) {
  const text = readFileSync(new URL(`${slug}.md`, DOCS), 'utf8')
  const [, front, body] = text.match(/^---\n([\s\S]*?)\n---\n+([\s\S]*)$/) ?? []
  const field = (name) => front?.match(new RegExp(`^${name}: (.+)$`, 'm'))?.[1]
  const title = field('title')
  const description = field('description')
  if (!title || !description) throw new Error(`docs/${slug}.md needs a title and a description`)
  return {
    slug,
    title,
    description,
    body: body
      .replace(/<picture>[\s\S]*? alt="([^"]+)"[\s\S]*?<\/picture>/g, 'Diagram: $1')
      .replace(/\]\(([^)\s]+)\)/g, (_, url) => `](${absolute(url)})`)
      .replace(/\b(href|src|srcset)="([^"]+)"/g, (_, name, url) => `${name}="${absolute(url)}"`),
  }
}

// https://llmstxt.org keeps H2 for lists of links, so every other heading moves one level down.
function llms({ title, body }) {
  const [summary, ...rest] = body.split('\n\n')
  const sections = rest.join('\n\n').split(/^(?=## )/m).map((section) => {
    const [, ...lines] = section.trim().split('\n')
    if (lines.every((line) => !line || line.startsWith('- ['))) return section
    return section.replace(/^```[\s\S]*?^```|^#+ /gm, (match) => (match.startsWith('#') ? `#${match}` : match))
  })
  return `# ${title}\n\n> ${summary}\n\n${sections.join('')}`
}

export function agentPages() {
  return {
    name: 'heldout-agent-pages',
    hooks: {
      'astro:build:done'({ dir }) {
        const pages = readdirSync(DOCS)
          .filter((name) => name.endsWith('.md'))
          .map((name) => read(name.slice(0, -3)))
        for (const page of pages) {
          const folder = ROOT_PAGES.includes(page.slug) ? new URL('../', dir) : dir
          writeFileSync(new URL(`${page.slug}.md`, folder), `# ${page.title}\n\n${page.description}\n\n${page.body}`)
        }
        for (const slug of ROOT_PAGES) renameSync(new URL(`${slug}/index.html`, dir), new URL(`../${slug}.html`, dir))
        const home = llms(pages.find((page) => page.slug === 'index'))
        writeFileSync(new URL('../llms.txt', dir), home)
        writeFileSync(new URL('../index.md', dir), home)
      },
    },
  }
}
