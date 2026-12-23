import { copyFileSync, readFileSync } from 'node:fs'
import { defineConfig } from 'astro/config'
import starlight from '@astrojs/starlight'
import { agentPages } from './src/plugins/agent-pages.mjs'
import { remarkFernDocs } from './src/plugins/remark-fern-docs.mjs'

// Use the brand mark for the favicon in both dev and static builds.
function fernAssets() {
  const source = new URL('../assets/fern-mark.svg', import.meta.url)
  return {
    name: 'fern-assets',
    hooks: {
      'astro:config:setup'({ updateConfig }) {
        updateConfig({
          vite: {
            plugins: [
              {
                name: 'fern-favicon-dev',
                configureServer(server) {
                  server.middlewares.use((req, res, next) => {
                    if (req.url === '/docs/fern-mark.svg') {
                      res.setHeader('content-type', 'image/svg+xml')
                      res.end(readFileSync(source))
                      return
                    }
                    next()
                  })
                },
              },
            ],
          },
        })
      },
      'astro:build:done'({ dir }) {
        copyFileSync(source, new URL('./fern-mark.svg', dir))
      },
    },
  }
}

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
      title: 'fern',
      disable404Route: true, // Vercel serves site/404.html for the whole domain.
      favicon: '/fern-mark.svg',
      // The wordmark already spells the name, so the title is only read aloud.
      logo: {
        dark: '../assets/fern-wordmark-dark.svg',
        light: '../assets/fern-wordmark-light.svg',
        replacesTitle: true,
      },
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
      customCss: ['./src/styles/fern.css'],
      components: {
        ThemeProvider: './src/components/ThemeProvider.astro',
        ThemeSelect: './src/components/ThemeSelect.astro',
      },
      expressiveCode: {
        themes: ['vitesse-dark', 'vitesse-light'],
        styleOverrides: {
          borderRadius: '8px',
          borderWidth: '1px',
          borderColor: 'var(--sl-color-hairline)',
          codeBackground: 'var(--fern-code-bg)',
          codeFontFamily: 'var(--sl-font-mono)',
          codeFontSize: '0.84375rem',
          codeLineHeight: '1.6',
          codePaddingBlock: '0.9rem',
          codePaddingInline: '1.1rem',
          frames: {
            frameBoxShadowCssValue: 'none',
            editorBackground: 'var(--fern-code-bg)',
            editorTabBarBackground: 'var(--fern-surface)',
            editorTabBarBorderBottomColor: 'var(--sl-color-hairline)',
            terminalBackground: 'var(--fern-code-bg)',
            terminalTitlebarBackground: 'var(--fern-surface)',
            terminalTitlebarBorderBottomColor: 'var(--sl-color-hairline)',
            inlineButtonBackground: 'var(--fern-surface)',
            inlineButtonBorder: 'var(--sl-color-hairline)',
            inlineButtonForeground: 'var(--fern-secondary)',
            inlineButtonBackgroundHoverOrFocusOpacity: '1',
            tooltipSuccessBackground: 'var(--sl-color-accent)',
            tooltipSuccessForeground: 'var(--sl-color-text-invert)',
          },
        },
      },
      sidebar: [
        'index',
        'learning',
        'app',
        'how-it-works',
        { label: 'Guides', items: ['messages', 'multi-model'] },
        { label: 'Settings', items: ['config', 'account'] },
        { label: 'Privacy and terms', items: ['privacy', 'terms'] },
      ],
    }),
    fernAssets(),
    agentPages(),
  ],
})
