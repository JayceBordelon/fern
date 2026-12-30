import { expect, test } from "vitest"
import { customers } from "../src/preview/chats/customers"
import { nightly } from "../src/preview/chats/nightly"
import { open, type Chat } from "../src/preview/host"

// Gives an answer and plays the chat to its end. Returns what the agents did, how the last reply begins, and how the agents stand.
function play(chat: Chat, answer: (host: ReturnType<typeof open>) => void) {
  const host = open(chat), steps = new Set<string>(), before = { ...host.steps }
  answer(host)
  for (let n = 0; n < 600; n++) {
    host.playback.jump(100)
    for (const [id, [, , label]] of Object.entries(host.steps)) if (before[id]?.[2] !== label) steps.add(label)
  }
  const replies = host.rows.flatMap((row) => (row.type === "item" && row.item.role === "assistant" ? [row.item.text ?? ""] : []))
  return { steps: [...steps], result: replies.at(-1)?.split(".")[0], states: new Set(host.job.agents.map(({ state }) => state)) }
}

// The request with the offered answers, and the message that quotes the question of an agent.
const choose = (answer: string) => (host: ReturnType<typeof open>) => {
  for (const request of host.open.keys()) host.handle({ op: "answer", request, allow: true, answers: { 0: answer } })
}
const write = (answer: string) => (host: ReturnType<typeof open>) => {
  const question = host.mail.findLast(({ kind }) => kind === "question")
  host.handle({ op: "send", id: "answer", text: `> implementer ${question?.from} asks (#${question?.seq})\n> ${question?.text}\n\n${answer}` })
}

test("A failed agent stays as it is or starts again, as the user says", () => {
  const { steps, ...left } = play(nightly, choose("Leave it as it is"))
  expect(steps).toEqual([])
  expect(left).toEqual({ result: "The nightly export still does not finish, because **Stream export** stays as it is", states: new Set(["finished", "failed"]) })
  expect(play(nightly, choose("Try again"))).toMatchObject({ result: "The nightly export finishes again", states: new Set(["finished"]) })
})

test("What the agent does and how the job ends fit the answer", () => {
  for (const [answer, step, result] of [
    ["Leave them alone", "Merging 2,102 pairs", "2,102 of 2,140 pairs are merged, and no invoice is lost"],
    ["Merge and keep both tax IDs", "Merging 2,140 pairs", "Every customer exists once now, and no invoice is lost"],
  ] as const) {
    const { steps, ...end } = play(customers, write(answer))
    expect(steps.filter((now) => now.startsWith("Merging"))).toEqual([step])
    expect(end).toEqual({ result, states: new Set(["finished"]) })
  }
})
