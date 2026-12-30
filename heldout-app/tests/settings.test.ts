import { expect, test } from "vitest"
import { outside, refuse } from "../src/preview/screens/made"
import { all, enter } from "./screen"

const inside = async (...[options]: Parameters<typeof enter>) => {
  const page = await enter(options)
  page.press(",", { ctrlKey: true })
  await page.sleep(30)
  return page
}

test("Each setting goes to its store and shows what comes back", async () => {
  const { app, app: { settings, session }, click, choose, control, note, sleep, act } = await inside()
  const turn = async (name: string) => {
    act(() => control(name).click())
    await sleep(0)
    return control(name).getAttribute("aria-checked")
  }
  click("Dark")
  expect(app.appearance.get()).toBe("dark")
  act(() => all(".segment").findLast(({ textContent }) => textContent === "Light")?.click())
  await sleep(0)
  expect(settings.dockIcon.get().value).toBe("light")
  click("While the lid is open, Keep the computer awake")
  await sleep(30)
  await choose("Off")
  expect([settings.awake.get().value?.mode, note("Keep the computer awake")]).toEqual(["off", "Off. Agents pause while the computer sleeps."])
  expect([await turn("Recall notes"), await turn("Learn from my corrections"), await turn("Let the Orchestrator save notes")]).toEqual(["false", "false", "false"])
  expect(session.memory.state.get().list).toMatchObject({ recall: false, learning: false, saves: false })
})

test("What cannot be undone happens only after a yes", async () => {
  const asked: unknown[] = []
  const { app: { settings }, act, control, click, question, sleep, press } = await inside({ answers: { session: ({ body }) => {
    if (body.op !== "chats") asked.push(body.op)
    return null
  } } })
  const ask = async (name: string, answer: string) => {
    act(() => control(name).click())
    await sleep(30)
    const [text] = question()
    if (answer) click(answer)
    else press("Escape")
    await sleep(30)
    return text
  }
  expect([await ask("Keep results of tasks", ""), settings.results.get().value]).toEqual(["Delete the results of all tasks?", true])
  expect([await ask("Keep results of tasks", "Delete results"), settings.results.get().value]).toEqual(["Delete the results of all tasks?", false])
  expect([await ask("Stop Heldout", ""), outside.get()]).toEqual(["Stop Heldout and all agents?", ""])
  expect([await ask("Stop Heldout", "Stop all"), outside.get()]).toEqual(["Stop Heldout and all agents?", "The app would stop the daemon and all agents now."])
  expect([await ask("Clear all of them", ""), asked]).toEqual(["Clear the permissions of this chat?", []])
  expect([await ask("Clear all of them", "Clear and restart"), asked]).toEqual(["Clear the permissions of this chat?", ["replace"]])
})

test("The permissions of a chat cannot be cleared during a reply", async () => {
  const { act, control, note, question } = await inside({ busy: true })
  act(() => control("Clear all of them").click())
  expect([control("Clear all of them").getAttribute("aria-disabled"), note("Clear all of them"), question()]).toEqual(["true", "Wait until the Orchestrator has finished its reply.", []])
})

test("What the daemon does not say has a reason, and no switch that looks like off", async () => {
  const silent = refuse("The daemon does not answer."), { row } = await inside({ answers: { awake: silent, results: silent, local_data: silent } })
  for (const name of ["Keep the computer awake", "Recall notes", "Keep results of tasks"]) {
    expect([row(name).querySelector("[role=alert]")?.textContent, row(name).querySelector("button")]).toEqual(["The daemon does not answer.", null])
  }
})
