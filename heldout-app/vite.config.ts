import { fileURLToPath } from "node:url"
import * as icons from "@phosphor-icons/react/ssr"
import react from "@vitejs/plugin-react"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { defineConfig } from "vitest/config"
import shell from "../desktop/src-tauri/tauri.conf.json" with { type: "json" }
import packages from "./package.json" with { type: "json" }
import { signs } from "../desktop/app/signs.ts"

const app = fileURLToPath(new URL("../desktop/app/src", import.meta.url))

// Both servers send the policy of the app, so what the app would block does not work here either. Development also needs the
// inline script of React and the socket of Vite.
const policy = shell.app.security.csp, nonce = "reload"
const developing = policy.replace("connect-src", `script-src 'self' 'nonce-${nonce}'; connect-src 'self' ws://127.0.0.1:*`)

export default defineConfig(({ command }) => ({
  // oxlint-disable-next-line import/namespace -- TypeScript checks these names.
  plugins: [react(), signs((icon) => renderToStaticMarkup(createElement(icons[icon], { weight: "bold" })))],
  // The build also works from another folder.
  base: "./",
  resolve: {
    alias: { "@app": app },
    // The modules of desktop/app take their packages from this folder.
    dedupe: Object.keys(packages.dependencies),
  },
  // Safari 16.4 is the oldest web view of the app. It loads the page from the disk, so one large file is fine.
  build: { target: "safari16.4", assetsInlineLimit: 0, modulePreload: { polyfill: false }, chunkSizeWarningLimit: 1000 },
  html: command === "serve" ? { cspNonce: nonce } : {},
  server: { host: "127.0.0.1", port: 3022, strictPort: true, fs: { allow: [".", "../brand", "../desktop/tests", app] }, headers: { "content-security-policy": developing } },
  preview: { host: "127.0.0.1", port: 3022, strictPort: true, headers: { "content-security-policy": policy } },
  // The macOS runners need up to nine times as long as a Mac of today.
  test: { testTimeout: 30_000, environment: "happy-dom", include: ["tests/**/*.test.{ts,tsx}"] },
}))
