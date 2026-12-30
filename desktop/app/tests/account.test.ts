// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { fault, openPage } from "./page"

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

const quiet = { text: "", bad: false }

test("Somebody signs in, and the page learns the email address alone", async () => {
  const { app: { account }, daemon, wait } = await openPage("outside")
  expect(account.state.get()).toEqual({ email: null, waiting: false, status: quiet })
  void account.signIn()
  await wait()
  expect(account.state.get().waiting).toBe(true)
  daemon.arrive()
  await wait()
  expect(account.state.get()).toEqual({ email: "mira@example.com", waiting: false, status: quiet })
})

test("An attempt that ends without a sign-in says why, and only the newest one counts", async () => {
  const { app: { account }, daemon, wait } = await openPage("outside")
  void account.signIn()
  await wait()
  // The page of Google opens once more, which ends the first attempt.
  const { arrive } = daemon
  void account.signIn()
  await wait()
  arrive("The sign-in was cancelled.")
  await wait()
  expect(account.state.get()).toEqual({ email: null, waiting: true, status: quiet })
  daemon.arrive("The sign-in server is busy. Try again in a minute.")
  await wait()
  expect(account.state.get()).toEqual({ email: null, waiting: false, status: { text: "The sign-in server is busy. Try again in a minute.", bad: true } })
  void account.signIn()
  await wait()
  void account.cancel()
  await wait()
  expect(account.state.get().status).toEqual({ text: "The sign-in was cancelled.", bad: false })
  // Coming back to the window does not take the reason away.
  await account.check()
  expect(account.state.get().status.text).toBe("The sign-in was cancelled.")
})

test("A sign-out keeps the reason if it fails, and one in a terminal shows as soon as the page looks", async () => {
  const { app: { account }, daemon, bridge } = await openPage("first"), { email } = account.state.get()
  bridge.answers.sign_out = () => Promise.reject(fault("store", "Could not delete the sign-in."))
  await expect(account.signOut()).rejects.toThrow("Could not delete the sign-in.")
  expect([email, account.state.get().email]).toEqual(["mira@example.com", "mira@example.com"])
  delete bridge.answers.sign_out
  await account.signOut()
  expect(account.state.get().email).toBeNull()
  daemon.signedOut = false
  await account.check()
  // A shell without an answer changes nothing.
  bridge.answers.account = () => Promise.reject("No answer.")
  await account.check()
  expect(account.state.get().email).toBe(email)
})

test("A message that is refused without a sign-in leads to it and stays in its field, and a sign-in that waits goes on", async () => {
  const { app: { account }, daemon, send, state, text, wait } = await openPage("finished")
  daemon.refuse.send = fault("signed_out", "Sign in with Google first.")
  await send("One more")
  expect([account.state.get().email, state().error, text()]).toEqual([null, "", "One more"])
  void account.signIn()
  await wait()
  await send("One more")
  expect(account.state.get().waiting).toBe(true)
})
