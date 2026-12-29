import { expect, test } from "vitest"
import { open } from "./page"

test("Search finds chats by title, project and state, and the best entry is chosen", async () => {
  const { app, other, act, texts, one, press, write, wait } = open()
  act(() => other.chat.head.patch({ state: "asks" }))
  press("k", { ctrlKey: true })
  await wait()
  expect(texts(".palette-row")).toEqual(["Move the queuepayments-api0s", "Fix the exportweb-dashboardNeeds you0s", "New chatCtrl+N", "Use dark appearance", "Follow the system appearance"])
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
  press("Enter")
  await wait()
  expect(app.current.get()).toBe(other.chat)
  expect(document.activeElement).toBe(one("textarea"))
})

test("Search says that it found nothing, and Escape brings the focus back", async () => {
  const { all, one, texts, press, write, act, wait } = open(), button = one(".bar-button")
  act(() => button.focus())
  press("k", { ctrlKey: true })
  await wait()
  expect(document.activeElement).toBe(one("[role=dialog] [role=combobox]"))
  write("xyz")
  expect(texts("[role=dialog] [role=status]")).toEqual(["Nothing found for “xyz”."])
  expect(all("[role=option]")).toEqual([])
  press("Escape")
  await wait()
  expect(all("[role=dialog]")).toEqual([])
  expect(document.activeElement).toBe(button)
})
