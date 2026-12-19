// Adapts repo docs/*.md for Starlight while keeping them valid standalone Markdown on GitHub.
const REPO_BLOB = 'https://github.com/JayceBordelon/fern/blob/main/'

function walk(node, visit) {
  visit(node)
  if (Array.isArray(node.children)) {
    for (const child of node.children) walk(child, visit)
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
        node.url = slug === 'index' ? `/docs/${hash}` : `/docs/${slug}/${hash}`
      }
    })
  }
}
