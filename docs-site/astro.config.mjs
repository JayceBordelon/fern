import { copyFileSync, readFileSync, rmSync } from 'node:fs'
import { defineConfig } from 'astro/config'
import starlight from '@astrojs/starlight'
import { remarkFernDocs } from './src/plugins/remark-fern-docs.mjs'

// Keeps site/fern-mark.svg as the single favicon source and lets site/404.html own every 404 route.
function fernAssets() {
  const source = new URL('../site/fern-mark.svg', import.meta.url)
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
        rmSync(new URL('./404.html', dir), { force: true })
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
      description: 'A terminal garden for Claude Code, Codex and Antigravity, with automatic worker routing.',
      favicon: '/fern-mark.svg',
      logo: {
        dark: '../site/fern-mark.svg',
        light: './src/assets/fern-mark-light.svg',
        alt: 'Fern',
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
        {
          label: 'Getting started',
          items: [{ label: 'Overview', slug: 'index' }],
        },
        {
          label: 'The garden',
          items: [{ label: 'How the garden works', slug: 'garden' }],
        },
        {
          label: 'Workers and routing',
          items: [
            { label: 'Many models, one garden', slug: 'multi-model' },
            { label: 'Learning from checked work', slug: 'feedback' },
          ],
        },
        {
          label: 'Configuration',
          items: [{ label: 'Preferences and roles', slug: 'config' }],
        },
        {
          label: 'Account and data',
          items: [{ label: 'Your Fern account', slug: 'account' }],
        },
      ],
    }),
    fernAssets(),
  ],
})
