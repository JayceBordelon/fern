import { expect, test } from "vitest"
import { enter, one } from "./screen"

const step = { id: "f1", text: "Then write down how to switch back.", status: "queued" }, last = { id: "f2", text: "!pnpm bench", command: true, status: "queued" }

const at = () => [document.activeElement?.localName, document.activeElement?.getAttribute("aria-label")]

test("What was paused without a sign-in goes on with Resume, once somebody has signed in", async () => {
  const { click, sleep, texts } = await enter({ signedOut: 0, waiting: { hold: "signed_out", items: [step] } })
  const says = () => [...texts(".queue-top > *"), ...texts(".queue-said")]
  expect(says()).toEqual(["1 follow-up", "Paused because nobody is signed in", step.text])
  click("Continue with Google")
  await sleep(30)
  expect(says()).toEqual(["1 follow-up", "Paused because nobody is signed in", "Resume", step.text])
  click("Resume")
  await sleep(30)
  expect([says(), document.activeElement]).toEqual([[""], one("textarea")])
})

test("A waiting message can be edited with the keys of the message box and removed, and the focus stays close", async () => {
  const { all, click, press, write, sleep, texts } = await enter({ waiting: { hold: "busy", items: [step, last] } })
  const said = () => texts(".queue-said")
  const edit = async (text: string, key: string, more?: KeyboardEventInit) => {
    click("Edit follow-up 1")
    await sleep(30)
    expect([at(), texts(".queue-top [role=status]")]).toEqual([["textarea", "Edit follow-up 1"], ["Waiting for your edit"]])
    write(text)
    // A line of its own, and the Enter that opened the field and is still held.
    press("Enter", { shiftKey: true })
    press("Enter", { repeat: true })
    expect(at()[0]).toBe("textarea")
    press(key, more)
    await sleep(30)
    return [said(), at()]
  }
  const remove = async () => {
    click("Remove follow-up 1")
    await sleep(30)
    click("Remove")
    await sleep(30)
  }
  // The user goes on writing.
  expect(await edit("Something else", "Escape")).toEqual([[step.text, "Result of pnpm bench"], ["textarea", "Message the Orchestrator"]])
  expect(await edit("Then tell the team.", "Enter")).toEqual([["Then tell the team.", "Result of pnpm bench"], ["textarea", "Message the Orchestrator"]])
  await remove()
  // Nobody can change what a command has printed.
  expect([said(), at(), all(".queue button").length]).toEqual([["Result of pnpm bench"], ["button", "Remove follow-up 1"], 1])
  await remove()
  expect([said(), document.activeElement]).toEqual([[], one("textarea")])
})

test("What may not have arrived is only sent again when the user says so", async () => {
  const { click, sleep, texts } = await enter({ waiting: { hold: "unconfirmed", items: [{ ...step, status: "unconfirmed" }] } })
  expect(texts(".queue-text > *, .queue-end > *")).toEqual([step.text, "Delivery not confirmed. Check the session before sending it again.", "Send again", "", ""])
  click("Send again, follow-up 1")
  await sleep(30)
  expect(texts(".queue li")).toEqual([])
})
