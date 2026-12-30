// Decisions the client waits for. Approvals and Codex questions share one box. Rust gives requests the same
// batch mark only when they match apart from their ids, so one review can answer them, still one id at a
// time. Questions of Claude stay in the conversation.
import type { ApprovalRequest, Field, Prompt, QuestionsRequest, SessionBody } from "../bridge/data"
import { pageTimers } from "../lib/clock"
import { product } from "../product"
import { Store } from "./store"

// A box that just appeared takes no answer for this long.
export const settleMs = 400
// Leave room for Stop and other answers on the channel to the daemon.
const batchSize = 10
const titles: Record<string, string> = {
  edit: "Allow file changes?", command: "Allow this command?", permissions: "Allow this access?", mcp: "Tool request",
}

export type Choice = "deny" | "once" | "session"
type Answer = Omit<Extract<SessionBody, { op: "answer" }>, "op">
type Answers = Record<string, string>

export interface Review {
  // The requests that one answer covers. The first one is on screen.
  rows: readonly Prompt[]
  entry: Prompt
  question: boolean
  title: string
  // How many more there are.
  status: string
  fields: readonly Field[]
  deny: string
  allow: string
  sending: boolean
}

// Questions of Claude, until the reader answers or skips them or the client goes on without an answer.
export interface InquiryState {
  state: "open" | "sending" | "answered" | "closed"
  answers: Answers
  // The number of the question on screen.
  at: number
}

export class Inquiry {
  readonly state = new Store<InquiryState>({ state: "open", answers: {}, at: 0 })

  constructor(readonly request: QuestionsRequest, private readonly send: (inquiry: Inquiry, answers: Answers) => Promise<void>) {}

  // Answers the question on screen, or skips it without a text. After the last one, all answers go out together, without
  // those that the user skipped.
  answer(text = "") {
    const { questions } = this.request, { state, answers: before, at } = this.state.get(), { id = "" } = questions[at] ?? {}
    if (state !== "open") return
    const { [id]: _, ...others } = before, answers = text.trim() ? { ...others, [id]: text.trim() } : others
    if (at + 1 < questions.length) this.state.patch({ answers, at: at + 1 })
    else {
      this.state.patch({ state: "sending", answers })
      void this.send(this, answers)
    }
  }

  back() {
    const { state, at } = this.state.get()
    if (state === "open" && at) this.state.patch({ at: at - 1 })
  }
}

export class Approvals {
  readonly review = new Store<Review | null>(null)
  // The questions of Claude that wait for an answer.
  readonly asked = new Store<readonly Inquiry[]>([])
  private entries = new Map<number, Prompt>()
  private single = new Set<string>()
  private inquiries = new Map<number, Inquiry>()
  private settled = -Infinity

  constructor(
    private readonly send: (answer: Answer) => Promise<unknown>,
    private readonly error: (reason: unknown) => void,
    private readonly changed: () => void,
    // Puts the questions of Claude into the conversation.
    private readonly ask: (inquiry: Inquiry) => void,
    private readonly now = pageTimers.now,
  ) {}

  get size() {
    return this.entries.size + this.inquiries.size
  }

  add(entry: Prompt) {
    if (entry.type === "questions" && entry.claude) {
      const inquiry = new Inquiry(entry, this.reply)
      this.inquiries.set(entry.request, inquiry)
      this.list()
      this.ask(inquiry)
      return
    }
    this.entries.set(entry.request, entry)
    this.show()
  }

  // The request was answered or withdrawn. That can come before the reply to our own answer, and the reply
  // says whether ours counted.
  remove(request: number) {
    const inquiry = this.inquiries.get(request)
    if (this.inquiries.delete(request)) this.list()
    if (inquiry?.state.get().state === "open") inquiry.state.patch({ state: "closed" })
    if (this.entries.delete(request)) this.show()
  }

  clear() {
    for (const request of [...this.inquiries.keys()]) this.remove(request)
    this.entries.clear()
    this.single.clear()
    this.show()
  }

  private list() {
    this.asked.set([...this.inquiries.values()])
  }

  private reply = async (inquiry: Inquiry, answers: Answers) => {
    const { request } = inquiry.request
    const known = () => this.inquiries.get(request) === inquiry
    try {
      await this.send({ request, allow: true, answers })
    } catch (reason) {
      if (!known()) inquiry.state.patch({ state: (reason as { code?: string })?.code === "gone" ? "closed" : "answered" })
      else {
        inquiry.state.patch({ state: "open" })
        this.error(reason)
      }
      return
    }
    inquiry.state.patch({ state: "answered" })
    if (!known()) return
    this.inquiries.delete(request)
    this.list()
    this.changed()
  }

  private next() {
    const rows = [...this.entries.values()], batch = rows[0]?.batch
    if (!batch || this.single.has(batch)) return rows.slice(0, 1)
    return rows.filter((row) => row.batch === batch).slice(0, batchSize)
  }

  private show() {
    const rows = this.next(), [entry] = rows, review = this.review.get()
    if (!entry) {
      this.review.set(null)
      return
    }
    if (review?.sending) return
    const same = rows.length === review?.rows.length && rows.every((row, i) => row === review.rows[i])
    if (!same && review) this.settled = this.now() + settleMs
    const question = entry.type === "questions", count = rows.length, others = this.entries.size - count
    const { kind, stops, fields } = entry as Partial<ApprovalRequest>
    this.review.set({
      rows, entry, question, sending: false, fields: (question ? entry.questions : fields) ?? [],
      title: question ? product + " needs your input" : titles[kind!] ?? "Allow this request?",
      status: [count > 1 && count + " identical requests", others > 0 && others + " more waiting"].filter(Boolean).join(" · "),
      deny: question ? "Skip" : (count > 1 ? "Decline all " + count : "Decline") + (stops ? " and stop" : ""),
      allow: question ? "Reply" : count > 1 ? "Allow all " + count + " once" : kind === "permissions" ? "Allow for turn" : "Allow once",
    })
  }

  // Whether a click counts. A double click does not, and neither does a press on a box that just changed under
  // the pointer. `clicks` is `event.detail`.
  accepts(clicks = 0) {
    const review = this.review.get()
    return !!review && !review.sending && clicks <= 1 && this.now() >= this.settled
  }

  reviewSingly() {
    const batch = this.review.get()?.entry.batch
    if (batch) this.single.add(batch)
    this.show()
  }

  async decide(choice: Choice, values: Answers = {}) {
    const review = this.review.get()
    if (!review || review.sending) return
    const answers = choice === "deny" ? {} : Object.fromEntries(Object.entries(values).filter(([, value]) => value))
    const sending = { ...review, sending: true }
    this.review.set(sending)
    let failure: unknown
    try {
      for (const entry of review.rows) {
        const { request } = entry
        // Skip a withdrawn request. Another session can reuse the number, never the entry.
        if (this.entries.get(request) !== entry) continue
        await this.send(entry.type === "questions" ? { request, allow: true, answers } : { request, allow: choice !== "deny", choice, answers })
        if (this.entries.get(request) === entry) this.entries.delete(request)
      }
    } catch (reason) {
      failure = reason
    }
    if (this.review.get() !== sending) return
    this.review.set({ ...sending, sending: false })
    this.show()
    this.changed()
    if (failure) this.error(failure)
  }
}
