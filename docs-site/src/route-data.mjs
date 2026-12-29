// Points each docs page at its Markdown copy from plugins/agent-pages.mjs and gives it the site's icons and preview image.
import { defineRouteMiddleware } from '@astrojs/starlight/route-data'
import { ROOT_PAGES } from './plugins/root-pages.mjs'

export const onRequest = defineRouteMiddleware(({ locals, site }) => {
  const { head, id } = locals.starlightRoute
  const root = ROOT_PAGES.includes(id)
  for (const { attrs } of head) if (attrs?.rel === 'shortcut icon') attrs.href = '/brand/tab-icon.svg'
  // The front page has the name of the app as its title, so Starlight would say it twice.
  if (!id) head.find(({ tag }) => tag === 'title').content = 'Heldout docs'
  if (root) {
    const address = new URL(`/${id}`, site).href
    for (const { attrs } of head) {
      if (attrs?.rel === 'canonical') attrs.href = address
      if (attrs?.property === 'og:url') attrs.content = address
    }
  }
  head.push(
    { tag: 'link', attrs: { rel: 'apple-touch-icon', href: '/brand/app-icon.png' } },
    { tag: 'link', attrs: { rel: 'describedby', type: 'text/plain', href: '/llms.txt' } },
    { tag: 'link', attrs: { rel: 'alternate', type: 'text/markdown', href: `${root ? '' : '/docs'}/${id || 'index'}.md` } },
    { tag: 'meta', attrs: { property: 'og:image', content: new URL('/og.png', site).href } },
  )
})
