// Questions that the Orchestrator passed on to the user. An agent can ask many more, so nobody is asked
// before the Orchestrator brings one into the conversation. An answer is a message that quotes the question.
import type { AgentMessage } from "../bridge/data"
import type { AskedQuestion } from "../lib/crew"
import type { Node } from "../lib/outline"
import { Store } from "./store"

type Asker = Pick<Node, "id" | "role" | "title" | "agent" | "family">

export interface Referral {
  row: Asker
  question: { seq: number; text: string }
  // Someone else was faster, and who.
  late?: string
}

export interface QuestionState {
  // The question that waits for the user, and the one that the next message answers.
  open: Referral | null
  context: Referral | null
}

export interface QuotedAnswer {
  text: string
  // The daemon has the message, and later: the client got it or it was taken back.
  accept: () => void
  settle: (result: "sent" | "removed") => void
}

export class Questions {
  readonly state = new Store<QuestionState>({ open: null, context: null })
  // The user's answers by question, until the Orchestrator relays them or someone is faster.
  private readonly sent = new Map<number, { row: Asker; delivered: boolean }>()

  constructor(
    private readonly note: (text: string) => void,
    // Whether the message field holds text.
    private readonly writing: () => boolean,
  ) {}

  update(asked: AskedQuestion | undefined, row: Asker | undefined) {
    const { open } = this.state.get()
    if (open?.question.seq === asked?.question.seq && open?.row.role === row?.role && open?.row.family === row?.family) return
    const next = row && asked ? { row, question: asked.question } : null
    // The next message answers it, unless the user has already begun to write something else.
    this.state.patch(next && next.question.seq !== open?.question.seq && !this.writing() ? { open: next, context: next } : { open: next })
  }

  reset() {
    this.sent.clear()
    this.state.patch({ open: null, context: null })
  }

  readonly reply = () => this.state.patch({ context: this.state.get().open })
  readonly clear = () => this.state.patch({ context: null })

  // An answer goes through the Orchestrator, so someone else can be faster. The daemon then refuses the late
  // one, which only the Orchestrator would see.
  settle(message: AgentMessage) {
    const { kind, from, re, seq: at } = message
    // An answer that the daemon refused reached nobody.
    if (message.rejected?.length) return
    const closes = (seq: number, { agent }: Asker) => (kind === "answer" ? re === seq : kind === "done" && from === agent && at > seq)
    const who = from === "lead" ? "The Orchestrator" : from, { context } = this.state.get()
    if (context && closes(context.question.seq, context.row)) {
      const late = who + (kind === "done" ? " already finished" : " answered first")
      this.state.patch({ context: this.writing() ? { ...context, late } : null })
    }
    for (const [seq, { row, delivered }] of this.sent) {
      if (!closes(seq, row)) continue
      this.sent.delete(seq)
      this.note(kind === "done" ? who + " finished before your reply arrived" :
        from === "lead" && delivered ? "Orchestrator relayed your answer to " + row.id :
        who + " answered " + row.id + " before your reply arrived")
    }
  }

  // The message with the question it answers, or null if it answers none.
  quote(text: string): QuotedAnswer | null {
    const { context } = this.state.get()
    if (!context) return null
    const { row, question } = context, { seq } = question
    const quoted = row.role + " " + row.id + " asks (#" + seq + ")\n" + question.text
    const answer = { row, delivered: false }
    return {
      text: quoted.replace(/^/gm, "> ") + "\n\n" + text,
      accept: () => {
        if (!this.state.get().context?.late) this.sent.set(seq, answer)
        this.clear()
      },
      settle: (result) => {
        answer.delivered = result === "sent"
        if (result === "removed" && this.sent.get(seq) === answer) this.sent.delete(seq)
      },
    }
  }
}
