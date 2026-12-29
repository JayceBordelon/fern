import { expect, test } from "vitest"
import { customers } from "../src/preview/chats/customers"
import { nightly } from "../src/preview/chats/nightly"
import { Playback } from "../src/preview/playback"
import type { Chat } from "../src/state/chat"

// Gives an answer and plays the chat to its end. Returns what the agents did, how the last reply begins, how the chat stands
// and how many agents are still waited for.
function play(make: (playback: Playback) => Chat, answer: string) {
  const playback = new Playback(), chat = make(playback), steps = new Set<string>()
  for (const { row } of chat.agents.all) row.subscribe(() => void steps.add(row.get().now))
  chat.send(answer)
  playback.jump(60_000)
  const replies = chat.conversation.live.get().flatMap((entry) => (entry.type === "message" ? [entry.state.get().text] : []))
  return { steps: [...steps], result: replies.at(-1)?.split(".")[0], state: chat.head.get().state, waits: chat.agents.running.get().length }
}

test("A failed agent stays as it is if the user wants that, and any other answer starts it again", () => {
  const { steps, ...left } = play(nightly, "Leave it as it is")
  expect(steps).toEqual([])
  expect(left).toEqual({ result: "The nightly export still does not finish, because **Stream export** stays as it is", state: "failed", waits: 0 })
  for (const answer of ["No", "no, leave it", "Don’t"]) expect(play(nightly, answer)).toEqual({ steps, ...left })
  for (const answer of ["Try again", "Use a cursor this time"]) expect(play(nightly, answer)).toMatchObject({ result: "The nightly export finishes again", state: "finished", waits: 0 })
})

test("What the agent does and how the job ends fit the answer", () => {
  for (const [answer, step, result] of [
    ["Leave them alone", "Merging 2,102 pairs", "2,102 of 2,140 pairs are merged, and no invoice is lost"],
    ["Merge and keep both tax IDs", "Merging 2,140 pairs", "Every customer exists once now, and no invoice is lost"],
    ["Ask support", "Merging the pairs", "The pairs are merged, and no invoice is lost"],
  ] as const) {
    const { steps, ...end } = play(customers, answer)
    expect(steps.filter((now) => now.startsWith("Merging"))).toEqual([step])
    expect(end).toEqual({ result, state: "finished", waits: 0 })
  }
})
