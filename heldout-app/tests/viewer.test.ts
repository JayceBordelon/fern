import { expect, test } from "vitest"
import type { Document, ViewRequest } from "@app/bridge/data"
import { projects } from "../src/preview/screens/documents"
import { outside, type Options } from "../src/preview/screens/made"
import { enter } from "./screen"

const claim: ViewRequest = { path: "src/queue/claim.ts", agent: "w2" }

const inside = async (request?: ViewRequest, options?: Options) => {
  const page = await enter(options), { act, all, click, one, screens, sleep } = page
  act(() => screens.open("viewer", request))
  await sleep(30)
  return {
    ...page,
    title: () => one(".screen .bar h2").textContent,
    marked: () => all("[data-marked]").map(({ dataset }) => Number(dataset["line"])),
    tap: async (name: string) => {
      click(name)
      await sleep(30)
    },
  }
}

test("Nothing in a file runs, whatever it says", async () => {
  const page = await inside({ path: "coverage/index.html" }), open = async (path: string) => {
    page.act(() => page.screens.open("viewer", { path }))
    await page.sleep(30)
  }
  const frame = page.one("iframe")
  expect([frame.getAttribute("sandbox"), frame.hasAttribute("src")]).toEqual(["", false])
  // Its own policy allows no script and nothing from elsewhere.
  expect(frame.getAttribute("srcdoc")).toMatch(/^.*?Content-Security-Policy" content="default-src 'none'/s)
  await open("docs/queue.svg")
  expect(page.all(".paper :is(svg, iframe)")).toEqual([])
  expect(page.one(".paper img").getAttribute("src")).toMatch(/^data:image\/svg\+xml/)
  await open("bench/latency.ipynb")
  expect([page.all(".paper script"), page.texts("p.cell-output")]).toEqual([[], ["Interactive output. It runs only in a notebook."]])
})

test("Changes say in words what came and what went, and the open file how much of it", async () => {
  const { tap, texts, title } = await inside(), lines = () => texts(".hunk-line[data-change]").map((text) => text.trim())
  expect([title(), lines().length, lines()[1]]).toEqual(["0042_jobs.sql", 10, "+added:   id bigserial PRIMARY KEY,"])
  await tap("DDeletedsrc/queue/redis.ts")
  expect([title(), lines()[0], texts(".counts")]).toEqual(["redis.ts", '−removed: import { createClient } from "redis"', ["−5"]])
})

// What a screen reader calls them.
const names = (nodes: Iterable<Element>) => [...nodes].map((node) => node.getAttribute("aria-label"))

test("Files stand under their author, and authors under the project that they changed", async () => {
  const { all, tap, title } = await inside(undefined, { answers: { code_files: () => projects } })
  const groups = all(".changed > section"), authors = groups.map((group) => names(group.querySelectorAll("li > section")))
  expect(names(groups)).toEqual(["shop/api", "billing/api", expect.stringContaining("dashboards-")])
  expect(authors).toEqual([["Orchestrator", "w1", "w2"], ["w3", "w4"], ["w5"]])
  expect(all(".changed section").every((node) => node.querySelector(":scope > ul[role=list]"))).toBe(true)
  expect(groups.map((group) => group.querySelector(".changed-top")?.textContent)).toEqual(["shop/api 4 files", "billing/api 1 file", expect.stringMatching(/ 1 file$/)])
  expect(all(".changed section").at(-3)?.textContent).toBe("w4 Worktree and branch removed.")
  expect(title()).toBe("README.md")
  await tap("MChangedsrc/queue/retry.ts")
  expect([title(), all(".changed-file[aria-current]").length]).toEqual(["retry.ts", 1])
})

test("A link in a file at the root of the repository counts from there", async () => {
  const asked: ViewRequest[] = [], load = ({ request }: { request: ViewRequest }): Document => {
    asked.push(request)
    return { kind: "markdown", text: "[next](b.md) and [far](/tmp/c.md)", path: request.path ?? "", start: "web/", agent: "lead" }
  }
  const { tap } = await inside({ path: "a.md", rooted: true }, { answers: { view_load: load } })
  await tap("next")
  await tap("far")
  expect(asked.map(({ path, rooted }) => [path, !!rooted])).toEqual([["a.md", true], ["b.md", true], ["/tmp/c.md", false]])
})

test("Lines are marked with a click, with Shift up to another one, and by their numbers", async () => {
  const { act, click, marked, one, press, write } = await inside(claim), field = () => one(".go-to input")
  const shift = (line: number) => act(() => void one(`[aria-label="Mark line ${line}"]`).dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true })))
  const type = (text: string) => {
    act(() => field().focus())
    write(text)
    press("Enter")
    return [marked(), field().getAttribute("value")]
  }
  click("Mark line 3")
  expect([marked(), field().getAttribute("value")]).toEqual([[3], "3"])
  shift(5)
  expect([marked(), field().getAttribute("value")]).toEqual([[3, 4, 5], "3-5"])
  expect(type("9-8")).toEqual([[8, 9], "8-9"])
  // It has no such line.
  expect(type("4000")).toEqual([[8, 9], "8-9"])
  expect(type("")).toEqual([[], ""])
  click("Mark line 7")
  click("Mark line 7")
  expect(marked()).toEqual([])
})

test("A long file is only drawn around the reader", async () => {
  const { all, marked } = await inside({ path: "src/queue/events.ts", line: 2600 }), lines = all(".code-line").map(({ dataset }) => Number(dataset["line"]))
  expect([lines[0], lines.length, marked()]).toEqual([2201, 600, [2600]])
  // What is not drawn has the height of its lines, so nothing jumps.
  expect(all(".code > [data-block]:empty").map((node) => node.getAttribute("style"))).toHaveLength(18)
})

test("A link leads from where its file is and back, and out of the app only after a yes", async () => {
  const { marked, question, tap, title } = await inside({ path: "docs/queue.md" })
  await tap("claim.ts:22")
  expect([title(), marked()]).toEqual(["claim.ts", [22]])
  await tap("Back")
  expect(title()).toBe("queue.md")
  await tap("Forward")
  expect(title()).toBe("claim.ts")
  await tap("Back")
  await tap("dashboard")
  expect(question()).toEqual(["Open this page in your browser?", "https://example.com/queue", "Cancel", "Open"])
  await tap("Open")
  expect([title(), outside.get()]).toEqual(["queue.md", "The app would open https://example.com/queue now."])
})

test("A file that cannot be shown says why and can be loaded again", async () => {
  let answer: Document = { kind: "notice", notice: "Too large to preview.", size: 214_000_000, reveal: true }
  const { sleep, tap, texts } = await inside(claim, { answers: { view_load: () => answer } })
  // A screen reader hears it too.
  expect([texts(".strip > p"), texts(".screen .chat > [role=status]")]).toEqual([["Too large to preview."], ["Too large to preview."]])
  answer = { kind: "text", text: "const a = 1", size: 11 }
  await tap("Reload")
  // Several changes in a row are one reload.
  await sleep(100)
  expect(texts(".code-line").map((text) => text.trim())).toEqual(["const a = 1"])
})

test("A file that the Orchestrator offers waits for an answer while the user writes", async () => {
  const { act, all, app, click, layers, one, sleep, texts } = await enter({ writing: true })
  const offer = async () => {
    act(() => void app.viewer.suggest({ path: "docs/switch-over.pdf" }))
    await sleep(30)
    return texts(".offer > p")
  }
  expect([await offer(), layers()]).toEqual([["The Orchestrator wants to show you switch-over.pdf."], []])
  click("Not now")
  expect([all(".offer"), document.activeElement]).toEqual([[], one("textarea")])
  await offer()
  click("Show")
  await sleep(30)
  expect(layers()).toEqual(["File beside"])
})
