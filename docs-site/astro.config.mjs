import { defineConfig } from 'astro/config'
import starlight from '@astrojs/starlight'
import { copyLogo, iconsInDev, writeSigns } from './src/icons.mjs'
import { agentPages } from './src/plugins/agent-pages.mjs'
import { remarkHeldoutDocs } from './src/plugins/remark-heldout-docs.mjs'

const home = new URL('../site/', import.meta.url)
writeSigns(home)
copyLogo(home)

export default defineConfig({
  site: 'https://heldout.app',
  base: '/docs',
  output: 'static',
  outDir: '../site/docs',
  markdown: {
    remarkPlugins: [remarkHeldoutDocs],
  },
  vite: { plugins: [iconsInDev] },
  integrations: [
    starlight({
      title: 'Heldout',
      disable404Route: true, // Vercel serves site/404.html for the whole domain.
      pagefind: true,
      social: [
        {
          icon: 'github',
          label: 'GitHub',
          href: 'https://github.com/JayceBordelon/heldout',
        },
      ],
      editLink: {
        baseUrl: 'https://github.com/JayceBordelon/heldout/edit/main/docs-site/',
      },
      routeMiddleware: './src/route-data.mjs',
      // One theme for the app, the home page and the docs. The last file leads Starlight to it.
      customCss: ['../site/tokens.css', '@fontsource-variable/geist/wght.css', '@fontsource-variable/geist-mono/wght.css', './src/styles/heldout.css'],
      components: {
        MobileMenuToggle: './src/components/MobileMenuToggle.astro',
        Sidebar: './src/components/Sidebar.astro',
        SiteTitle: './src/components/SiteTitle.astro',
        SocialIcons: './src/components/SocialIcons.astro',
        ThemeProvider: './src/components/ThemeProvider.astro',
        ThemeSelect: './src/components/ThemeSelect.astro',
      },
      expressiveCode: {
        themes: ['vitesse-dark', 'vitesse-light'],
        // Long lines wrap as in the app. Folder trees scroll.
        defaultProps: { wrap: true, hangingIndent: 2, overridesByLang: { text: { wrap: false } } },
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
          gutterBorderWidth: '0px',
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
        { slug: 'index', label: 'Get started' },
        'learning',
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
