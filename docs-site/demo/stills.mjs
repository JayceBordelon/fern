// Takes the pictures that stand in for the live demo: one for wide and one for narrow pages without JavaScript, and the
// preview of a link to the site. `node docs-site/demo/build.mjs --stills` runs this. Commit the pictures.
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { open, serve, wait } from "../scripts/browser.mjs"

export async function take(site) {
  const here = fileURLToPath(new URL(".", import.meta.url)), server = await serve(site)
  // Without motion, the demo stands on a frame with agents at work.
  const shoot = async (path, width, height, change, selector, scale, file, format) => {
    const page = await open({ width, height, reduce: true })
    try {
      await page.go(server.origin + path)
      await page.evaluate(change)
      await page.evaluate("document.fonts.ready")
      await wait(1000)
      const clip = await page.evaluate(`(({ x, y, width, height }) => ({ x, y, width, height }))(document.querySelector("${selector}").getBoundingClientRect())`)
      const { data } = await page.send("Page.captureScreenshot", { ...format, clip: { ...clip, scale } })
      writeFileSync(file, Buffer.from(data, "base64"))
    } finally {
      await page.close()
    }
  }
  const webp = { format: "webp", quality: 80 }
  try {
    await Promise.all([
      shoot("/demo/", 1200, 560, "", ".frame", 2, join(here, "still.webp"), webp),
      shoot("/demo/", 390, 740, "", ".frame", 2, join(here, "still-narrow.webp"), webp),
      // The name and the window, which goes on below the picture.
      shoot("/", 1200, 630, `
        document.body.innerHTML = '<p class="name">Heldout</p><iframe src="/demo/"></iframe>'
        document.body.style = "display: block; padding: 40px 60px; min-height: 0; height: 630px; overflow: hidden"
        document.querySelector("p").style = "margin-bottom: 32px; font-size: 64px; line-height: 72px; letter-spacing: -0.035em"
        document.querySelector("iframe").style = "width: 900px; height: 560px; border: 0; color-scheme: light; zoom: 1.2"
        new Promise((done) => { document.querySelector("iframe").onload = done })`, "body", 1, join(site, "og.png"), { format: "png" }),
    ])
  } finally {
    await server.close()
  }
}
