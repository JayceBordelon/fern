import { fileURLToPath } from "node:url"
import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"

const app = fileURLToPath(new URL("../desktop/app/src", import.meta.url))

export default defineConfig({
  plugins: [react()],
  // The build also works from another folder.
  base: "./",
  resolve: {
    alias: { "@app": app },
    // The modules of desktop/app take their packages from this folder.
    dedupe: ["react", "react-dom", "temml"],
  },
  // Safari 16.4 is the oldest web view of the app. It loads the page from the disk, so one large file is fine.
  build: { target: "safari16.4", assetsInlineLimit: 0, modulePreload: { polyfill: false }, chunkSizeWarningLimit: 800 },
  server: { host: "127.0.0.1", port: 3022, strictPort: true, fs: { allow: [".", app] } },
  preview: { host: "127.0.0.1", port: 3022, strictPort: true },
})
