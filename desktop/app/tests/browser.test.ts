// Scrolling needs the layout of a real browser. The built page runs on the scripted daemon.
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build } from "vite"
import { afterAll, beforeAll, expect, onTestFinished, test } from "vitest"
import { browser, chrome, limits } from "../../tests/chromium.mjs"
import { models } from "./page"

const root = fileURLToPath(new URL("..", import.meta.url)), dist = mkdtempSync(join(tmpdir(), "heldout-page-"))
// The build takes longer than the 10 s of a hook on a busy runner.
beforeAll(() => build({ root, logLevel: "error", build: { outDir: dist, emptyOutDir: true } }), 60_000)
afterAll(() => rmSync(dist, { recursive: true, force: true }))

// What `shell` leaves in the page.
declare const daemon: any, frame: () => Promise<void>, until: (test: () => unknown) => Promise<void>, pass: (ms: number) => Promise<void>
declare const errors: string[]

// Stands in for the shell. It runs in the page, before the page starts.
function shell(Daemon: any, scene: string, models: unknown, limit: number) {
  const daemon = new Daemon(scene), handlers = new Map<number, (event: unknown) => void>(), events: Record<string, (event: unknown) => void> = {}, errors: string[] = []
  const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  const page = window as any, timer = setTimeout, stop = clearTimeout, due = new Map<unknown, { at: number; act: () => void }>()
  let advance: ((ms: number) => void) | undefined
  // Waits for what a test expects instead of a time. Held time goes on during the wait.
  async function until(test: () => unknown) {
    for (const end = Date.now() + limit; !test();) {
      if (Date.now() > end) throw new Error("Timed out waiting for " + test)
      await new Promise((resolve) => timer(resolve, 10))
      advance?.(10)
    }
    return frame()
  }
  // Holds the timers and the clock of the page. `pass` lets their time and that of the animations go by at once.
  function hold() {
    // A whole number, so that adding to it and subtracting again gives the exact time.
    let now = Math.ceil(performance.now()), last = 0
    performance.now = () => now
    page.setTimeout = (act: (...args: unknown[]) => void, ms = 0, ...args: unknown[]) => {
      due.set("held" + ++last, { at: now + ms, act: () => act(...args) })
      return "held" + last
    }
    page.setInterval = (act: () => void, ms: number) => {
      const id = "held" + ++last, again = () => due.set(id, { at: now + ms, act: () => (again(), act()) })
      again()
      return id
    }
    page.clearTimeout = page.clearInterval = (id: any) => due.delete(id) || stop(id)
    const jump = (to: number) => {
      if (to > now) for (const animation of document.getAnimations()) (animation.currentTime as number) += to - now
      now = to
    }
    advance = (ms) => {
      const end = now + ms
      for (;;) {
        const [next] = [...due].filter(([, { at }]) => at <= end).sort(([, a], [, b]) => a.at - b.at)
        if (!next) break
        due.delete(next[0])
        jump(next[1].at)
        next[1].act()
      }
      jump(end)
    }
    page.pass = (ms: number) => {
      advance!(ms)
      return frame()
    }
  }
  daemon.connect((type: string, payload: unknown) => events[type]?.({ payload }))
  page.__TAURI_INTERNALS__ = {
    transformCallback: (act: (event: unknown) => void) => handlers.set(handlers.size + 1, act).size,
    invoke: async (name: string, args: any) => {
      if (name === "plugin:event|listen") return void (events[args.event] = handlers.get(args.handler)!)
      return name === "chat_info" ? { models, workspace: daemon.workspace } : daemon.invoke(name, args)
    },
  }
  addEventListener("error", (event) => errors.push(event.message))
  addEventListener("unhandledrejection", (event) => errors.push(String(event.reason?.message ?? event.reason)))
  Object.assign(window, { daemon, errors, frame, until, hold })
}

async function open(scene: string) {
  const setup = "import {Daemon} from " + JSON.stringify(new URL("../../tests/session-daemon.js", import.meta.url)) + "\n" +
    "localStorage.clear();(" + shell + ")(Daemon," + [scene, models, limits.wait].map((value) => JSON.stringify(value)) + ")"
  const html = readFileSync(join(dist, "index.html"), "utf8")
    .replace("<head>", '<head><base href="' + pathToFileURL(dist) + '/"><script type="module">' + setup + "</script>")
  const page = await browser({ after: onTestFinished }, chrome, html, 1100, 760, true)
  const run = (act: (...args: any[]) => unknown, ...args: unknown[]) => page.evaluate("(" + act + ")(..." + JSON.stringify(args) + ")")
  await run(() => until(() => document.querySelectorAll(".said").length > 20))
  // Keeps the time where it is until `pass`.
  await page.evaluate("hold()")
  return { ...page, run }
}

test.skipIf(!chrome)("Older rows arrive above without moving what the reader looks at, each once and in order", { timeout: limits.test }, async () => {
  const { run } = await open("long")
  expect(await run(() => {
    const log = document.querySelector("#log")!
    return [Math.round(log.scrollHeight - log.clientHeight - log.scrollTop), daemon.calls.some(({ op }: any) => op === "page")]
  })).toEqual([0, false])
  expect(await run(async () => {
    const log = document.querySelector("#log")!, users = () => document.querySelectorAll(".said").length, jumps = []
    while (users() < daemon.rows.filter(({ type }: any) => type === "turn").length) {
      const count = users()
      log.dispatchEvent(new WheelEvent("wheel", { deltaY: -300 }))
      log.scrollTop = Math.min(log.scrollTop, 900)
      await new Promise(requestAnimationFrame)
      const seen = [...document.querySelectorAll(".said")].find((node) => node.getBoundingClientRect().top > 0)!, { top } = seen.getBoundingClientRect()
      await until(() => users() > count)
      jumps.push(Math.abs(seen.getBoundingClientRect().top - top))
    }
    return Math.max(...jumps)
  })).toBeLessThanOrEqual(1)
  expect(await run(() => [...document.querySelectorAll<HTMLElement>(".said")].every((node, n) => node.innerText === "Question " + n))).toBe(true)
  expect(await run(() => errors)).toEqual([])
})

test.skipIf(!chrome)("The newest text stays in view until the reader scrolls up, and then nothing else moves the page", { timeout: limits.test }, async () => {
  const page = await open("long"), { run } = page
  const wheel = (deltaY: number) => page.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: 300, y: 300, deltaX: 0, deltaY })
  const key = async (key: string, windowsVirtualKeyCode: number, modifiers = 0) => {
    if (key !== "Tab") await run(() => document.querySelector<HTMLElement>("#log")!.focus({ preventScroll: true }))
    for (const type of ["keyDown", "keyUp"]) await page.send("Input.dispatchKeyEvent", { type, key, windowsVirtualKeyCode, modifiers, ...(key === " " && { text: key }) })
  }
  const resize = (width: number, height: number) => page.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false })
  const pad = (height: string) => run(async (height: string) => {
    document.querySelector<HTMLElement>(".composer")!.style.paddingTop = height
    await frame()
  }, height)
  const shrink = () => run(async () => {
    const last = document.querySelector<HTMLElement>('[role="log"]')!.lastElementChild as HTMLElement
    last.style.display = "none"
    await frame()
    last.style.display = ""
  })
  const rows: [name: string, ends: boolean, act: () => Promise<unknown>][] = [
    ["wheel", true, () => wheel(-300)], ["Page Up", true, () => key("PageUp", 33)], ["Home", true, () => key("Home", 36)],
    ["Shift and Space", true, () => key(" ", 32, 8)],
    ["arrow keys", true, async () => {
      for (let i = 0; i < 4; i++) await key("ArrowUp", 38)
    }],
    ["key right before a stall", true, () => run(async () => {
      const log = document.querySelector("#log")!
      log.dispatchEvent(new KeyboardEvent("keydown", { key: "PageUp", bubbles: true }))
      log.scrollTop -= 300
      await pass(700)
    })],
    ["scroll bar", true, () => run(async () => {
      const log = document.querySelector("#log")!, point = (type: string) => log.dispatchEvent(new PointerEvent(type, { bubbles: true, buttons: +(type === "pointerdown") }))
      point("pointerdown")
      log.scrollTop -= 300
      await frame()
      point("pointerup")
    })],
    ["touch", true, () => run(async () => {
      const log = document.querySelector("#log")!
      log.dispatchEvent(new Event("touchmove"))
      log.scrollTop -= 300
      await frame()
    })],
    ["Tab further up", true, async () => {
      await run(() => [...document.querySelectorAll<HTMLElement>("#log footer button")].at(-6)!.focus({ preventScroll: true }))
      await key("Tab", 9)
    }],
    ["find in page", true, () => run(() => {
      const match = [...document.querySelectorAll(".said")].at(-6)!
      getSelection()!.selectAllChildren(match)
      match.scrollIntoView()
    })],
    ["opened tool calls", true, () => run(async () => {
      [...document.querySelectorAll<HTMLElement>("#log .tools > .fold")].at(-4)!.click()
      await frame()
    })],
    ["wheel down", false, () => wheel(300)],
    ["click on a message", false, async () => {
      for (const type of ["mousePressed", "mouseReleased"]) await page.send("Input.dispatchMouseEvent", { type, x: 300, y: 300, button: "left", clickCount: 1 })
    }],
    ["old position", false, () => run(async () => {
      document.querySelector("#log")!.scrollTop -= 200
      await frame()
    })],
    ["shorter content", false, shrink],
    ["taller composer", false, async () => {
      await pad("120px")
      await pad("")
    }],
    ["window", false, async () => {
      await resize(900, 500)
      await resize(1100, 760)
    }],
  ]
  const grow = () => run(async () => {
    for (let i = 0; i < 3; i++) {
      daemon.delta("live", "Another line of the reply.\n\n".repeat(4))
      await frame()
    }
  })
  const at = () => run(() => {
    const log = document.querySelector("#log")!
    return {
      gap: Math.round(log.scrollHeight - log.clientHeight - log.scrollTop), follows: !document.querySelector(".newest"),
      seen: [...document.querySelectorAll(".said")].at(-20)!.getBoundingClientRect().top,
    }
  }) as Promise<{ gap: number; follows: boolean; seen: number }>
  const latest = () => run(async () => {
    document.querySelector<HTMLElement>(".newest")?.click()
    await frame()
  })
  // The wheel and a key scroll over several frames.
  const moved = async () => {
    await page.until('!!document.querySelector(".newest")')
    await run(async () => {
      const log = document.querySelector("#log")!
      for (let top; top !== log.scrollTop;) {
        top = log.scrollTop
        await frame()
        await frame()
      }
    })
  }
  await run(async () => {
    daemon.begin({ id: "live", text: "Go on" })
    await frame()
  })
  await grow()
  for (const [name, ends, act] of rows) {
    await latest()
    expect(await at(), name).toMatchObject({ gap: 0, follows: true })
    await act()
    if (ends) await moved()
    const before = await at()
    await grow()
    expect(await at(), name).toMatchObject(ends ? { follows: false, seen: before.seen } : { follows: true, gap: 0 })
  }
  // Someone who reads further up stays there whatever else happens.
  await latest()
  await wheel(-300)
  await moved()
  await page.evaluate("pass(600)")
  const { seen } = await at()
  for (const act of [shrink, () => pad("120px"), () => pad(""), grow]) {
    await act()
    await grow()
    expect(await at()).toMatchObject({ seen, follows: false })
  }
  // Back at the end, following starts again.
  await wheel(100000)
  await page.until('!document.querySelector(".newest")')
  expect(await run(() => errors)).toEqual([])
})
