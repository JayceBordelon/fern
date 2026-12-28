import react from "@vitejs/plugin-react"
import { defineConfig } from "vitest/config"

export default defineConfig({
  plugins: [react()],
  base: "./",
  // The oldest web view: Safari 16.4 on macOS 13.3. WebKitGTK 4.1 is newer.
  build: { target: "safari16.4", assetsInlineLimit: 0, modulePreload: { polyfill: false }, license: { fileName: "licenses.md" } },
  test: { include: ["tests/**/*.test.{ts,tsx}"] },
})
