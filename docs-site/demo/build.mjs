// Builds the live demo on the home page: the window of the app with the scripted session of its preview.
//
//   node docs-site/demo/build.mjs [heldout-app] [site] [--stills]
//
// It takes the sources of the app as they are, so run it again after the app changes. --stills also takes new pictures of it.
import { readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build } from "vite"
import { copyLogo, writeSigns } from "../src/icons.mjs"

const here = dirname(fileURLToPath(import.meta.url)), repo = resolve(here, "../..")
const given = process.argv.slice(2).filter((word) => word !== "--stills")
const [app, site] = [given[0] || process.env.HELDOUT_APP || join(repo, "heldout-app"), given[1] || join(repo, "site")].map((path) => resolve(path))

const bundle = () => build({
  configFile: false,
  root: here,
  base: "/demo/",
  logLevel: "warn",
  esbuild: { jsx: "automatic" },
  resolve: {
    alias: { "@heldout": join(app, "src"), "@app": join(app, "../desktop/app/src") },
    // Every package comes from docs-site, so the app needs no packages of its own here.
    dedupe: Object.keys(JSON.parse(readFileSync(join(app, "package.json"), "utf8")).dependencies),
  },
  build: {
    outDir: join(site, "demo"),
    emptyOutDir: true,
    target: "safari16.4",
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
    chunkSizeWarningLimit: 800,
    rollupOptions: {
      output: {
        entryFileNames: "[name]-[hash].js",
        chunkFileNames: "[name]-[hash].js",
        // The pages in site/ load the same fonts, so those keep their names.
        assetFileNames: ({ names: [name] }) => name.endsWith(".woff2") ? "[name][extname]" : "[name]-[hash][extname]",
      },
      // Packages mark their client parts for React on a server, which there is none here.
      onwarn: (warning, warn) => warning.code === "MODULE_LEVEL_DIRECTIVE" || warn(warning),
    },
  },
})

const home = pathToFileURL(site + "/")
writeSigns(home)
copyLogo(home)
await bundle()
if (process.argv.includes("--stills")) {
  const { take } = await import("./stills.mjs")
  await take(site)
  // The demo holds two of the pictures.
  await bundle()
}
