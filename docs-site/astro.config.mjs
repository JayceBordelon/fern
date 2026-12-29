import { defineConfig } from 'astro/config'
import starlight from '@astrojs/starlight'
import { writeSigns } from './src/icons.mjs'
import { agentPages } from './src/plugins/agent-pages.mjs'
import { remarkFernDocs } from './src/plugins/remark-fern-docs.mjs'

writeSigns(new URL('../site/', import.meta.url))

export default defineConfig({
  site: 'https://fern-agent.com',
  base: '/docs',
  output: 'static',
  outDir: '../site/docs',
  markdown: {
    remarkPlugins: [remarkFernDocs],
  },
  integrations: [
    starlight({
      title: 'Heldout',
      disable404Route: true, // Vercel serves site/404.html for the whole domain.
      pagefind: true,
      social: [
        {
          icon: 'github',
          label: 'GitHub',
          href: 'https://github.com/JayceBordelon/fern',
        },
      ],
      editLink: {
        baseUrl: 'https://github.com/JayceBordelon/fern/edit/main/docs-site/',
      },
      routeMiddleware: './src/route-data.mjs',
      // One theme for the app, the home page and the docs. The last file leads Starlight to it.
      customCss: ['../site/tokens.css', '@fontsource-variable/geist/wght.css', '@fontsource-variable/geist-mono/wght.css', './src/styles/heldout.css'],
      components: {
        Sidebar: './src/components/Sidebar.astro',
        SiteTitle: './src/components/SiteTitle.astro',
        SocialIcons: './src/components/SocialIcons.astro',
        ThemeProvider: './src/components/ThemeProvider.astro',
        ThemeSelect: './src/components/ThemeSelect.astro',
      },
      expressiveCode: {
        themes: ['vitesse-dark', 'vitesse-light'],
        styleOverrides: {
          borderRadius: 'var(--round-large)',
          borderWidth: '1px',
          borderColor: 'var(--border)',
          codeBackground: 'var(--window)',
          codeForeground: 'var(--text)',
          codeFontFamily: 'var(--mono)',
          codeFontSize: 'var(--ui)',
          codeLineHeight: 'var(--ui-line)',
          codePaddingBlock: 'var(--space-m)',
          codePaddingInline: 'var(--space-l)',
          uiFontFamily: 'var(--mono)',
          uiFontSize: 'var(--small)',
          frames: {
            frameBoxShadowCssValue: 'none',
            editorTabBarBackground: 'var(--window)',
            editorTabBarBorderBottomColor: 'var(--border)',
            editorActiveTabBackground: 'var(--window)',
            editorActiveTabForeground: 'var(--quiet)',
            editorActiveTabIndicatorTopColor: 'transparent',
            terminalBackground: 'var(--window)',
            terminalTitlebarBackground: 'var(--window)',
            terminalTitlebarForeground: 'var(--quiet)',
            terminalTitlebarBorderBottomColor: 'var(--border)',
            tooltipSuccessBackground: 'var(--accent)',
            tooltipSuccessForeground: 'var(--window)',
          },
        },
      },
      sidebar: [
        // These two titles still have the old name.
        { slug: 'index', label: 'Get started' },
        { slug: 'learning', label: 'How Heldout learns' },
        'app',
        'how-it-works',
        { label: 'Guides', items: ['messages', 'multi-model'] },
        { label: 'Settings', items: ['config', 'account'] },
        { label: 'Privacy and terms', items: ['privacy', 'terms'] },
      ],
    }),
    agentPages(),
  ],
})
