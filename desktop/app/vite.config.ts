import react from "@vitejs/plugin-react"
import { defineConfig } from "vitest/config"
import shell from "../src-tauri/tauri.conf.json" with { type: "json" }

// The page in development has the policy of the app, plus what reloading needs: the inline script of React and the
// socket of Vite. Only the server of scripts/dev.sh sends it, so no build can ship it.
const nonce = "reload"
const policy = shell.app.security.csp.replace("connect-src", `script-src 'self' 'nonce-${nonce}'; connect-src 'self' ws://localhost:*`)

export default defineConfig(({ command }) => ({
  plugins: [react()],
  base: "./",
  // The oldest web view: Safari 16.4 on macOS 13.3. WebKitGTK 4.1 is newer.
  build: { target: "safari16.4", assetsInlineLimit: 0, modulePreload: { polyfill: false }, license: { fileName: "licenses.md" } },
  html: command === "serve" ? { cspNonce: nonce } : {},
  server: { headers: { "content-security-policy": policy } },
  test: { include: ["tests/**/*.test.{ts,tsx}"] },
}))
