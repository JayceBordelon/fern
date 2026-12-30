import { expect, test, vi } from "vitest"
import type { CommandRow } from "@app/bridge/data"
import { Store } from "@app/state/store"
import { read } from "../src/preview/address"
import { Agent } from "../src/preview/job"
import { sceneAt } from "../src/preview/screens/play"
import { places } from "../src/preview/screens/scenes"
import { all, enter, visit } from "./screen"

const labels = (node: HTMLElement) => [...document.querySelectorAll(`[id="${node.getAttribute("aria-labelledby")}"], label[for="${node.id}"]`)].map(({ textContent }) => textContent).join("")
const named = (node: HTMLElement) => node.getAttribute("aria-label") ?? (labels(node) || node.closest("label")?.textContent || node.title || node.textContent)

test.each(places)("$label: each state looks like no other, and all controls have a name and can be reached", async ({ screen, scenes }) => {
  const told = vi.spyOn(console, "error"), seen = new Map<string, string>(), wrong: string[] = []
  for (const { state } of scenes) {
    // oxlint-disable-next-line no-await-in-loop -- There is only one page.
    const { shows, leave } = await visit(`#/${screen}?state=${state}&pause`), parts = all(":is(.screen, .welcome, .dialog, .offer, .queue, .switching, .briefing, .menu, .sign-in) *")
    const complain = (what: string, selector = "*") => (node: HTMLElement) => node.matches(selector) && wrong.push(`${state}: ${what} ${node.outerHTML.slice(0, 200)}`)
    if (!parts.length || seen.has(shows)) wrong.push(`${state}: looks like ${seen.get(shows) ?? "no screen"}`)
    seen.set(shows, state)
    parts.filter((node) => /^(An error stopped|This file cannot be shown)/.test(node.textContent)).forEach(complain("broken"))
    parts.filter((node) => !named(node)).forEach(complain("no name", "button, input, textarea, iframe, audio, video, section[tabindex], [role=separator][tabindex]"))
    // WebKit leads only to a button with a `tabIndex`, and takes a list without bullets for none.
    parts.forEach(complain("not reached", "button:not([tabindex])"))
    parts.filter((node) => !node.closest(".reply")).forEach(complain("no list", ":is(ul, ol):not([role])"))
    leave()
  }
  expect(wrong).toEqual([])
  expect(told).not.toHaveBeenCalled()
  told.mockRestore()
  // One screen has dozens of states, and a small machine draws them many times slower.
}, 90_000)

test("The start page leads to every state of every screen", async () => {
  const { leave } = await visit("")
  const scenes = all("a").map((link) => sceneAt(read(link.getAttribute("href") ?? "")))
  expect(new Set(scenes)).toEqual(new Set([undefined, ...places.flatMap((place) => place.scenes)]))
  leave()
})

const said = () => all(".reply").at(-1)?.textContent.length ?? 0

test("A page takes the place of the chat, which goes on, and only an Escape without a step back stops the reply", async () => {
  const { act, app, host: { job }, one, layers, pass, press, sleep } = await enter(), answers = () => !!app.session.state.get().phase
  act(() => {
    job.add(new Agent("a", "Alpha"))
    job.hear("Tell me", () => job.say("A long story. ".repeat(200)))
  })
  pass(1000)
  const before = said()
  press(",", { ctrlKey: true })
  await sleep(30)
  expect([layers(), document.activeElement]).toEqual([["Settings"], one(".sheet")])
  // Nobody gets into the chat under it, and the agents stay in sight.
  expect(["textarea", ".agents"].map((part) => !!one(part).closest("[inert]"))).toEqual([true, false])
  pass(1000)
  expect(said()).toBeGreaterThan(before)
  press("Escape")
  await sleep(30)
  expect([layers(), document.activeElement, answers()]).toEqual([[], one("textarea"), true])
  press("Escape")
  await sleep(30)
  expect(answers()).toBe(false)
})

test("A file or an output stands beside the chat, and each key leads one step", async () => {
  const { app, act, screens, layers, press, sleep } = await enter(), row: CommandRow = { type: "command", id: "c", command: "ls", status: "done", code: 0, output: "a" }
  const after = async (key: string, more: KeyboardEventInit = { ctrlKey: true }) => {
    press(key, more)
    await sleep(30)
    return layers()
  }
  const escape = () => after("Escape", {}), side = { ctrlKey: true, code: "Backslash" }
  await act(() => app.viewer.open({ path: "docs/queue.md" }))
  act(() => screens.open("output", { command: new Store({ row }) }))
  expect(layers()).toEqual(["Output of a command beside"])
  expect(await after(",")).toEqual(["Output of a command beside", "Settings"])
  expect([await escape(), await escape()]).toEqual([["Output of a command beside"], ["File beside"]])
  expect(await after("|", { ...side, shiftKey: true })).toEqual(["File"])
  expect([await after("\\", side), await after("\\", side)]).toEqual([[], ["File beside"]])
  await after(",")
  expect(await after("n")).toEqual([])
  expect(app.session.state.get().empty).toBe(true)
})

test("Nothing leads around a question, and after it the focus is where it was", async () => {
  const { layers, question, click, press, sleep } = await enter()
  press(",", { ctrlKey: true })
  await sleep(30)
  click("Sign out…")
  for (const key of ["k", "n", ","]) press(key, { ctrlKey: true })
  await sleep(30)
  expect([layers(), question()[0], document.activeElement?.textContent, all(".palette")]).toEqual([["Settings"], "Sign out of Heldout?", "Cancel", []])
  press("Escape")
  await sleep(30)
  expect([layers(), question(), document.activeElement?.textContent]).toEqual([["Settings"], [], "Sign out…"])
})

test("Search leads to every screen, and from there to a chat", async () => {
  const { layers, texts, press, write, sleep } = await enter()
  const find = async (name: string) => {
    press("k", { ctrlKey: true })
    await sleep(30)
    write(name)
    press("Enter")
    await sleep(50)
    return layers()
  }
  expect([await find("Settings"), await find("Personalization"), await find("Connections")]).toEqual([["Settings"], ["Personalization"], ["Connections"]])
  expect([await find("Event log"), texts(".segment[aria-pressed=true]")]).toEqual([["History"], ["Event log"]])
  expect([await find("Failure history"), texts(".segment[aria-pressed=true]")]).toEqual([["History"], ["Failure history"]])
  expect(await find("Files and changes")).toEqual(["File beside"])
  await find("Settings")
  expect([await find("nightly"), texts(".chat:not(.screen *) h1")]).toEqual([["File beside"], ["The nightly export of all invoices has not finished since Tuesday. Find out why and fix it."]])
})
