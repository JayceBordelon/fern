// Takes the pictures that stand in for the live demo on pages without JavaScript, one for wide and one for narrow pages.
// `node docs-site/demo/build.mjs --stills` runs this. Commit the pictures.
import { writeFileSync } from "node:fs"
import { open, serve, wait } from "../scripts/browser.mjs"

export async function take(site) {
  const server = await serve(site)
  // Without motion, the demo stands on a frame with agents at work.
  const shoot = async (name, width, height) => {
    const page = await open({ width, height, reduce: true })
    try {
      await page.go(server.origin + "/demo/")
      await page.evaluate("document.fonts.ready")
      await wait(1000)
      const clip = await page.evaluate(`(({ x, y, width, height }) => ({ x, y, width, height, scale: 2 }))(document.querySelector(".frame").getBoundingClientRect())`)
      const { data } = await page.send("Page.captureScreenshot", { format: "webp", quality: 80, clip })
      writeFileSync(new URL("public/" + name, import.meta.url), Buffer.from(data, "base64"))
    } finally {
      await page.close()
    }
  }
  try {
    await Promise.all([shoot("still.webp", 1200, 560), shoot("still-narrow.webp", 390, 740)])
  } finally {
    await server.close()
  }
}
