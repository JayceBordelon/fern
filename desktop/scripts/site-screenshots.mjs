// Run node desktop/scripts/site-screenshots.mjs after installing the Desktop dependencies.
// The same headless webview as the sidebar tests receives a simulated conversation.
import { writeFileSync } from "node:fs"
import { chrome, desktop } from "../tests/sidebar-page.mjs"
import { icon } from "./dock-icons.mjs"

async function conversation() {
  await begin("Add an elevation profile to the trail map.")
  connection("connecting")
  const work = [
    ["Draw the profile", "coder", "gpt-6.3-astra", "Plotting the climbs", 2],
    ["Link chart and map", "designer", "gemini-4-neon", "Matching hover states", 1],
    ["Test trail data", "tester", "claude-sonnet-5-6", "Checking missing points", 3],
    ["Check keyboard access", "reviewer", "claude-haiku-5-5", "Testing focus order", 1],
  ]
  for (const [index, [title, role, model, label, done]] of work.entries()) {
    const n = index + 1
    agent(n, { model, role })
    task(n, { title, model, role, claimed_by: "w"+n, state: "in_progress" })
    row("milestone", { agent_id: "w"+n, label, done, total: 4 })
  }
  connection("live")
  chat("item", { item: { id: "reply", role: "assistant",
    text: "The trail data already includes elevation. I’ll add a chart below the map so you can trace each climb along the route." } })
  chat("plan", { steps: [
    { step: "Check the trail data", status: "completed" },
    { step: "Connect the chart to the map", status: "inProgress" },
    { step: "Test trails with gaps in elevation", status: "pending" },
  ] })
  await frame()
  return document.fonts.ready.then(frame)
}

if (!chrome) throw new Error("Set CHROME_BIN to a Chromium executable")
const site = new URL("../../site/", import.meta.url)
const width = 960, height = 528
let close
try {
  const { send, evaluate } = await desktop({ after(fn) { close = fn } }, width, height)
  await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 2, mobile: false })
  await evaluate(`(${conversation})()`)
  for (const mode of ["dark", "light"]) {
    await evaluate(`$("appearance").value = "${mode}", $("appearance").dispatchEvent(new Event("change")), frame()`)
    const errors = await evaluate("errors")
    if (errors.length) throw new Error(errors.join("\n"))
    // Give small screens a legible crop of the same window.
    const sidebar = await evaluate('$("sidebar").offsetWidth')
    for (const [view, w, h] of [["desktop", width, height], ["agents", sidebar, 448]]) {
      const clip = { x: 0, y: 0, width: w, height: h, scale: 1 }
      const { data } = await send("Page.captureScreenshot", { format: "webp", quality: 88, clip })
      writeFileSync(new URL(`${view}-${mode}.webp`, site), Buffer.from(data, "base64"))
    }
    writeFileSync(new URL(`icon-${mode}.svg`, site), icon(mode)+"\n")
  }
} finally {
  await close?.()
}
