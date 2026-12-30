import * as icons from "@phosphor-icons/react/ssr"
import react from "@vitejs/plugin-react"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { defineConfig } from "vitest/config"
import shell from "../src-tauri/tauri.conf.json" with { type: "json" }
import { signs } from "./signs.ts"

// The page in development has the policy of the app, plus what reloading needs: the inline script of React and the
// socket of Vite. Only the server of scripts/dev.sh sends it, so no build can ship it.
const nonce = "reload"
const policy = shell.app.security.csp.replace("connect-src", `script-src 'self' 'nonce-${nonce}'; connect-src 'self' ws://localhost:*`)

export default defineConfig(({ command }) => ({
  // oxlint-disable-next-line import/namespace -- TypeScript checks these names.
  plugins: [react(), signs((icon) => renderToStaticMarkup(createElement(icons[icon], { weight: "bold" })))],
  base: "./",
  // The oldest web view: Safari 16.4 on macOS 13.3. WebKitGTK 4.1 is newer.
  build: { target: "safari16.4", assetsInlineLimit: 0, modulePreload: { polyfill: false }, license: { fileName: "licenses.md" } },
  html: command === "serve" ? { cspNonce: nonce } : {},
  server: { headers: { "content-security-policy": policy } },
  // The browser keeps every core of a small machine busy, so its tests run when the others are done.
  test: {
    // The macOS runners need up to nine times as long as a Mac of today.
    testTimeout: 30_000,
    projects: [
      { extends: true, test: { name: "page", include: ["tests/**/*.test.{ts,tsx}"], exclude: ["tests/browser.test.ts"] } },
      { extends: true, test: { name: "browser", include: ["tests/browser.test.ts"], sequence: { groupOrder: 1 } } },
    ],
  },
}))
