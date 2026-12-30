import { expect, test } from "vitest"
import type { ApprovalRequest, QuestionsRequest } from "../src/bridge/data"
import { Approvals, type Inquiry } from "../src/state/approvals"
import { handClock } from "./clock"

const tick = () => new Promise((resolve) => setTimeout(resolve))
const tool = (request: number, batch?: string, more: Partial<ApprovalRequest> = {}): ApprovalRequest =>
  ({ type: "approval", kind: "mcp", request, batch, command: "computer-use", reason: "Click Save?", fields: [], ...more })
const decision = (request: number, choice: string) => ({ request, allow: choice !== "deny", choice, answers: {} })

function setup() {
  const { timers, pass } = handClock(), sent: any[] = [], errors: unknown[] = [], inquiries: Inquiry[] = []
  const ui = { reply: async (_: any): Promise<unknown> => null, renders: 0 }
  const approvals = new Approvals((answer) => {
    sent.push(answer)
    return ui.reply(answer)
  }, (reason) => errors.push(reason), () => ui.renders++, (inquiry) => inquiries.push(inquiry), timers.now)
  // What a click does, `detail` clicks in a row.
  const press = async (choice: "deny" | "once" | "session", detail = 1) => {
    if (approvals.accepts(detail)) await approvals.decide(choice)
  }
  return { approvals, sent, errors, inquiries, ui, press, wait: pass, review: () => approvals.review.get(), ids: () => sent.map(({ request }) => request) }
}

test.each(["once", "deny"] as const)("One review answers identical requests, each under its own id and in order: %s", async (choice) => {
  const { approvals, ui, sent, press, wait, review } = setup(), order: string[] = []
  ui.reply = async ({ request }) => {
    order.push("start " + request)
    await tick()
    order.push("end " + request)
  }
  for (const entry of [tool(11, "a"), tool(12, "b", { reason: "Click Delete?" }), tool(13, "a"), tool(14, "a")]) approvals.add(entry)
  expect(review()).toMatchObject({ status: "3 identical requests · 1 more waiting", deny: "Decline all 3", allow: "Allow all 3 once" })
  wait(400)
  await press(choice)
  expect(sent).toEqual([11, 13, 14].map((id) => decision(id, choice)))
  expect(order).toEqual([11, 13, 14].flatMap((id) => ["start " + id, "end " + id]))
  // The different request still needs its own answer.
  expect(review()).toMatchObject({ entry: { reason: "Click Delete?" }, deny: "Decline", allow: "Allow once" })
  expect([approvals.size, ui.renders]).toEqual([1, 1])
})

test("Requests that only read alike are never joined", async () => {
  const { approvals, review, press, wait, ids } = setup()
  // Rust leaves out the mark, or gives different ones, when hidden arguments differ.
  for (const entry of [tool(1), tool(2), tool(3, "x"), tool(4, "y")]) approvals.add(entry)
  for (const [id, rest] of [[1, "3 more waiting"], [2, "2 more waiting"], [3, "1 more waiting"], [4, ""]] as const) {
    expect(review()!.status).toBe(rest)
    wait(400)
    await press("once")
    expect(ids().at(-1)).toBe(id)
  }
  expect(review()).toBeNull()
})

test("A large burst is split into bounded reviews", async () => {
  const { approvals, review, press, wait, ids } = setup()
  for (let id = 1; id <= 13; id++) approvals.add(tool(id, "a"))
  expect(review()!.status).toBe("10 identical requests · 3 more waiting")
  wait(400)
  await press("once")
  expect(ids()).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
  expect(review()!.status).toBe("3 identical requests")
})

test("A prompt that changes under the pointer or gets a double click is not answered", async () => {
  const { approvals, press, wait, sent, ids } = setup()
  approvals.add(tool(1, "a"))
  approvals.add(tool(2, "a"))
  await press("once")
  wait(399)
  await press("once")
  wait(1)
  await press("once", 2)
  expect(sent).toEqual([])
  approvals.add(tool(3, "b"))
  await press("once")
  // A request queued behind the review does not hold it up. The next prompt gets its own pause.
  await press("once")
  expect(ids()).toEqual([1, 2])
  wait(400)
  await press("once")
  // A prompt that opens in an empty box can be answered at once.
  approvals.add(tool(4, "a"))
  await press("once")
  expect(ids()).toEqual([1, 2, 3, 4])
})

test("An identical request that arrives after the answer asks again", async () => {
  const { approvals, ui, press, wait, ids, sent } = setup()
  let finish = () => {}
  ui.reply = () => new Promise<void>((resolve) => (finish = resolve))
  approvals.add(tool(1, "a"))
  const first = press("once")
  approvals.add(tool(2, "a"))
  await press("once")
  finish()
  await first
  expect([approvals.size, ids()]).toEqual([1, [1]])
  wait(400)
  void press("deny")
  expect(sent.at(-1)).toEqual(decision(2, "deny"))
})

test("Reviewing one by one separates the answers and lasts until the turn ends", async () => {
  const { approvals, review, press, wait, sent } = setup()
  approvals.add(tool(1, "a"))
  approvals.add(tool(2, "a"))
  approvals.reviewSingly()
  expect(review()!.status).toBe("1 more waiting")
  wait(400)
  await press("once")
  approvals.add(tool(3, "a"))
  expect(review()!.allow).toBe("Allow once")
  wait(400)
  await press("deny")
  expect(sent).toEqual([decision(1, "once"), decision(2, "deny")])
  approvals.clear()
  approvals.add(tool(4, "a"))
  approvals.add(tool(5, "a"))
  expect(review()!.status).toBe("2 identical requests")
})

test.each<[Partial<ApprovalRequest>, string, string]>([
  [{ kind: "permissions" }, "Decline", "Allow for turn"], [{ stops: true }, "Decline and stop", "Allow once"], [{ kind: "command" }, "Decline", "Allow once"],
])("Access for the turn and a refusal that ends it both say so: %o", (more, deny, allow) => {
  const { approvals, review } = setup()
  approvals.add(tool(1, undefined, more))
  expect(review()).toMatchObject({ deny, allow })
})

test("A failed answer keeps what is left, reports it and waits for the person", async () => {
  const { approvals, ui, press, wait, ids, errors, review, sent } = setup()
  for (const id of [1, 2, 3]) approvals.add(tool(id, "a"))
  ui.reply = async ({ request }) => {
    if (request === 2) throw "Codex disconnected."
  }
  wait(400)
  await press("once")
  expect([ids(), errors, review()!.deny]).toEqual([[1, 2], ["Codex disconnected."], "Decline all 2"])
  ui.reply = async () => {}
  wait(400)
  await press("deny")
  expect(sent.slice(2)).toEqual([decision(2, "deny"), decision(3, "deny")])
})

test("A session frame stops a running batch before the same numbers appear again", async () => {
  const { approvals, ui, press, wait, sent, errors } = setup()
  let finish = { resolve: () => {}, reject: (_: unknown) => {} }
  ui.reply = () => new Promise<void>((resolve, reject) => (finish = { resolve, reject }))
  for (const id of [1, 2]) approvals.add(tool(id, "a", { session: "scope" }))
  wait(400)
  const first = press("session")
  approvals.clear()
  for (const id of [1, 2]) approvals.add(tool(id, "a"))
  finish.resolve()
  await first
  expect([sent, approvals.size]).toEqual([[decision(1, "session")], 2])
  // The requests that came with the frame are not blocked by the old answer.
  wait(400)
  const second = press("deny")
  approvals.clear()
  finish.reject("late failure")
  await second
  expect([errors, sent.length]).toEqual([[], 2])
})

test("A withdrawn request leaves the review and is never answered", async () => {
  const { approvals, ui, press, wait, ids, review } = setup()
  let finish = () => {}
  ui.reply = () => new Promise<void>((resolve) => (finish = resolve))
  for (const id of [1, 2, 3]) approvals.add(tool(id, "a"))
  approvals.remove(1)
  approvals.remove(99)
  expect(review()!.status).toBe("2 identical requests")
  wait(400)
  const answer = press("once")
  approvals.remove(3)
  finish()
  await answer
  expect([ids(), review(), approvals.size]).toEqual([[2], null, 0])
})

test("Questions and forms send only filled fields", async () => {
  const { approvals, sent, wait, review } = setup()
  approvals.add({ type: "questions", request: 1, questions: [{ id: "color", question: "Which color?" }, { id: "why", question: "Why?" }] })
  approvals.add(tool(2, undefined, { fields: [{ id: "app", label: "App", options: ["Preview"], required: true }] }))
  expect(review()).toMatchObject({ title: "Heldout needs your input", deny: "Skip", allow: "Reply", status: "1 more waiting" })
  await approvals.decide("once", { color: "Green", why: "" })
  wait(400)
  await approvals.decide("once", { app: "Preview" })
  approvals.add({ type: "questions", request: 3, questions: [{ id: "why", question: "Why?" }] })
  await approvals.decide("deny", { why: "typed" })
  expect(sent).toEqual([{ request: 1, allow: true, answers: { color: "Green" } }, { request: 2, allow: true, choice: "once", answers: { app: "Preview" } }, { request: 3, allow: true, answers: {} }])
})

const questions: QuestionsRequest = { type: "questions", claude: true, request: 8, questions: [
  { id: "0", header: "Branch", question: "Which branch?", options: [{ label: "Main" }, { label: "Next" }] },
  { id: "1", question: "What to run?", multiSelect: true, options: [{ label: "Tests" }, { label: "Lint" }] },
] }
const single = { ...questions, questions: questions.questions.slice(0, 1) }

test("Questions of Claude come one at a time, and all answers go out after the last one", async () => {
  const { approvals, inquiries, sent } = setup(), sentAnswers = () => sent.map(({ answers }) => answers)
  approvals.add(questions)
  const [inquiry] = inquiries
  expect([approvals.size, approvals.review.get(), approvals.asked.get()]).toEqual([1, null, [inquiry]])
  inquiry!.answer("Main")
  inquiry!.back()
  inquiry!.answer(" Next ")
  expect([sent, inquiry!.state.get().at]).toEqual([[], 1])
  inquiry!.answer("Tests, <script>")
  inquiry!.answer("Tests again")
  await tick()
  expect(sent).toEqual([{ request: 8, allow: true, answers: { 0: "Next", 1: "Tests, <script>" } }])
  expect([approvals.size, approvals.asked.get(), inquiry!.state.get().state]).toEqual([0, [], "answered"])
  // Skipping one keeps the answer to the other, also when it takes an answer back.
  approvals.add(questions)
  inquiries[1]!.answer("Main")
  inquiries[1]!.back()
  inquiries[1]!.answer()
  inquiries[1]!.answer("Lint")
  approvals.add(single)
  inquiries[2]!.answer()
  await tick()
  expect(sentAnswers().slice(1)).toEqual([{ 1: "Lint" }, {}])
})

test("A failed answer can be sent again, and a withdrawn question cannot", async () => {
  const { approvals, inquiries, ui, sent, errors } = setup()
  ui.reply = async () => {
    throw "offline"
  }
  approvals.add(single)
  inquiries[0]!.answer("release")
  await tick()
  expect([errors, approvals.size, inquiries[0]!.state.get().state]).toEqual([["offline"], 1, "open"])
  approvals.remove(8)
  inquiries[0]!.answer("release")
  expect([sent.length, inquiries[0]!.state.get().state]).toEqual([1, "closed"])
})

test.each([[null, "answered"], [{ code: "offline" }, "answered"], [{ code: "gone" }, "closed"]])(
  "An answered question shows what was sent, whichever word about its end comes first: %o", async (failure, state) => {
    const { approvals, inquiries, ui, errors } = setup()
    let answered = () => {}
    ui.reply = () => new Promise<void>((resolve, reject) => (answered = () => (failure ? reject(failure) : resolve())))
    approvals.add(single)
    inquiries[0]!.answer("Next")
    // The daemon tells every window before it answers this one, and the number can already belong to another question.
    approvals.remove(8)
    approvals.add(questions)
    answered()
    await tick()
    expect([inquiries[0]!.state.get(), approvals.size, errors]).toEqual([{ state, answers: { 0: "Next" }, at: 0 }, 1, []])
  })
