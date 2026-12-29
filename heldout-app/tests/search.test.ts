import { expect, test } from "vitest"
import { open } from "./page"

test("Search finds chats by title, project and state, and the best entry is chosen", async () => {
  const { app, job, other, act, texts, one, press, write, wait } = open()
  act(() => other.chat.head.patch({ state: "asks" }))
  press("k", { ctrlKey: true })
  await wait()
  expect(texts(".palette-row")).toEqual(["Move the queuepayments-api0s", "Fix the exportweb-dashboardNeeds you0s", "New chatCtrl+N", "Use dark appearance"])
  for (const text of ["export", "needs you", "web dash", "dash fix"]) {
    write(text)
    expect(texts(".palette-row")).toEqual(["Fix the exportweb-dashboardNeeds you0s"])
  }
  // A name that begins with the text comes before a project that contains it.
  write("us")
  expect(texts(".palette-row")).toEqual(["Use dark appearance"])
  write("export")
  const field = one(".palette input"), chosen = document.getElementById(field.getAttribute("aria-activedescendant") ?? "")
  expect(chosen?.textContent).toContain("Fix the export")
  // These end a word of an input method.
  for (const more of [{ isComposing: true }, { keyCode: 229 }]) press("Enter", more)
  expect(app.current.get()).toBe(job.chat)
  press("Enter")
  expect(app.current.get()).toBe(other.chat)
})

test("Search counts the other chats that wait for the user, as a number and in words", () => {
  const { app, job, other, act, one, texts } = open(), question = { text: "Which one?", options: [], answer: () => {} }
  const button = () => one(".bar-button:last-child"), says = () => [button().textContent.trim(), button().getAttribute("aria-label"), ...texts(".bar [role=status]")]
  act(() => job.chat.questions.set([question]))
  expect(says()).toEqual(["Search", "Search", ""])
  act(() => other.chat.questions.set([question, question]))
  expect(says()).toEqual(["Search 1", "Search, 1 chat needs you", "1 chat needs you"])
  act(() => app.newChat())
  expect(says()).toEqual(["Search 2", "Search, 2 chats need you", "2 chats need you"])
})

test("Search says that it found nothing", async () => {
  const { all, texts, press, write, wait } = open()
  press("k", { ctrlKey: true })
  await wait()
  write("xyz")
  expect(texts("[role=dialog] [role=status]")).toEqual(["Nothing found for “xyz”."])
  expect(all("[role=option]")).toEqual([])
})

test("When Search closes, the focus is back where it was, or in the chat that Search leads to", async () => {
  const { all, one, texts, act, click, press, write, wait } = open(), button = () => one(".bar-button:last-child")
  const search = async (close: () => void, start = () => press("k", { ctrlKey: true })) => {
    start()
    await wait()
    expect(document.activeElement).toBe(one("[role=dialog] [role=combobox]"))
    close()
    await wait()
    expect(all("[role=dialog]")).toEqual([])
    return document.activeElement
  }
  expect(await search(() => press("Escape"), () => click("Search"))).toBe(button())
  expect(await search(() => {
    write("export")
    press("Enter")
  })).toBe(one("textarea"))
  expect(texts("h1")).toEqual(["Fix the export"])
  expect(await search(() => press("k", { ctrlKey: true }))).toBe(one("textarea"))
  // The new chat is open already, and still the keys lead to it.
  click("New chat")
  act(() => button().focus())
  expect(await search(() => press("n", { ctrlKey: true }))).toBe(one("textarea"))
})
