import { expect, test } from "vitest"
import { never, refuse } from "../src/preview/screens/made"
import { all, enter, one } from "./screen"

const google = "Continue with Google"

// It stands only in a window without a chat.
async function first(signedOut: number | string) {
  const page = await enter({ first: true, signedOut }), { texts } = page
  return { ...page, says: () => [...texts(".welcome [role=status]"), ...texts(".welcome-end button")] }
}

test("The first start says at each step where it is and what to do next", async () => {
  const { says, click, focused, sleep } = await first(20)
  expect(says()).toEqual(["", google])
  click(google)
  expect(says()).toEqual(["Continue in your browser.", "Cancel", "Open the page again"])
  click("Cancel")
  await sleep(0)
  expect(says()).toEqual(["The sign-in was cancelled.", google])
  click(google)
  await sleep(40)
  expect([says(), focused()]).toEqual([["Signed in as ada@example.com", "Start"], "Start"])
  expect(one(".welcome").textContent).toContain("Online, Heldout keeps only your email address and what the sign-in needs with it.")
  // Never a picture of anybody.
  expect(all(".welcome img")).toEqual([])
  click("Start")
  await sleep(30)
  expect([all(".welcome"), document.activeElement]).toEqual([[], one("textarea")])
})

test("A sign-in that fails says why, and can start again", async () => {
  const { says, click, sleep } = await first("No sign-in arrived within 5 minutes.")
  click(google)
  await sleep(0)
  expect([says(), one(".welcome .sign").dataset["state"]]).toEqual([["No sign-in arrived within 5 minutes.", google], "failed"])
})

test("Nothing leads around the first start, and Escape only ends a sign-in that waits", async () => {
  const { app, says, click, press, sleep, layers } = await first(Infinity), { run } = app.session.state.get()
  for (const key of ["k", "n", ","]) press(key, { ctrlKey: true })
  press("Escape")
  await sleep(30)
  expect([all(".palette"), layers(), app.session.state.get().run, !!one(".sign-in").closest("[inert]"), says()]).toEqual([[], [], run, true, ["", google]])
  click(google)
  press("Escape")
  await sleep(0)
  expect(says()).toEqual(["The sign-in was cancelled.", google])
})

test.each([["Whoever is signed in", {}], ["Nobody, before the app knows who is signed in,", { answers: { account: never } }]])("%s sees the first start or a sign-in", async (_, options) => {
  await enter({ first: true, ...options })
  expect(all(".welcome, .sign-in")).toEqual([])
})

test("Signing out leaves the chat, with the sign-in in the place of the message box", async () => {
  const { click, control, focused, layers, press, question, sleep, texts } = await enter({ signedOut: 0 })
  expect([all(".welcome"), focused(), texts(".sign-in [role=status]")]).toEqual([[], "Sign in", ["Agents finish what they work on, but nothing new starts."]])
  click(google)
  await sleep(30)
  expect([all(".sign-in"), document.activeElement]).toEqual([[], one("textarea")])
  press(",", { ctrlKey: true })
  await sleep(30)
  click("Sign out…")
  await sleep(30)
  expect(question()).toEqual(["Sign out of Heldout?", "Agents finish what they work on, but nothing new starts until you sign in again. Chats, notes and settings stay on this computer.", "Cancel", "Sign out"])
  click("Sign out")
  await sleep(30)
  expect([layers(), control("Nobody is signed in").textContent]).toEqual([["Settings"], google])
  press("Escape")
  await sleep(30)
  expect([layers(), texts(".sign-in button")]).toEqual([[], [google]])
})

test("A sign-out that fails says why, and the email stays", async () => {
  const { click, press, row, sleep } = await enter({ answers: { sign_out: refuse("Could not delete the session.") } })
  press(",", { ctrlKey: true })
  await sleep(30)
  click("Sign out…")
  await sleep(30)
  click("Sign out")
  await sleep(30)
  expect(row("ada@example.com").querySelector("[role=alert]")?.textContent).toBe("Could not delete the session.")
})
