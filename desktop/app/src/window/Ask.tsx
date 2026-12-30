import { PencilSimpleIcon, QuestionIcon, ShieldIcon } from "@phosphor-icons/react"
import { useId, useState, type FormEvent, type ReactNode } from "react"
import type { Field, QuestionOption } from "../bridge/data"
import type { Inquiry, Review } from "../state/approvals"
import { Button } from "../parts/Button"
import { useStore } from "../state/use"
import { useApp } from "./app"
import "./ask.css"

// What waits for the user, one thing at a time and right above the message box: a permission, a question of the Orchestrator, a
// call by another client, and then the question of an agent. That one stays in view while the message box answers it.
export function Ask() {
  const { session: { approvals, handoffs, correcting }, questions } = useApp(), review = useStore(approvals.review), [inquiry] = useStore(approvals.asked), card = useStore(handoffs.card)
  const { open, context } = useStore(questions.state), corrects = useStore(correcting)
  if (!review && inquiry) return <><InquiryView key={inquiry.request.request} inquiry={inquiry} />{corrects && <Corrects />}</>
  const first = review ? <Permission key={review.entry.request} review={review} /> : card && <HandoffCard />
  return <>{first}{corrects ? <Corrects /> : (first ? !inquiry && context : open ?? context) && <AgentQuestion />}</>
}

// The question or the title, and what else waits.
const Title = ({ id, icon: Icon = QuestionIcon, more, children }: { id: string; icon?: typeof QuestionIcon; more?: string; children: ReactNode }) => (
  <p role="status"><span className="ask"><Icon size={16} /><span id={id}>{children}</span>{more && <span className="quiet small number">{more}</span>}</span></p>
)

const filled = (form: HTMLFormElement) => Object.fromEntries([...new FormData(form)].map(([id, value]) => [id, typeof value === "string" ? value : ""]))

// A tool call that needs a yes, or a question of Codex. Enter in a field gives the narrowest answer.
function Permission({ review: { rows, entry, title, status, fields, question, deny, allow, sending } }: { review: Review }) {
  const app = useApp(), { approvals } = app.session, id = useId()
  const decide = (choice: "deny" | "session") => ({ detail }: { detail: number }) => {
    if (approvals.accepts(detail)) void approvals.decide(choice).then(app.focusField)
  }
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (approvals.accepts(1)) void approvals.decide("once", filled(event.currentTarget)).then(app.focusField)
  }
  const asked = entry.type === "approval" ? entry : null, lines = asked?.command?.split("\n").length ?? 0
  return (
    <form id="approval" aria-labelledby={id} onSubmit={submit}>
      <Title id={id} icon={question ? QuestionIcon : ShieldIcon} more={status}>{title}</Title>
      {lines > 1 && <p className="quiet small">{lines} lines. Read the entire command.</p>}
      {asked?.command && <pre className="asked" tabIndex={0} role="group" aria-label="Command">{asked.command}</pre>}
      {asked?.path && <p className="mono asked-line">{asked.path}</p>}
      {asked?.reason && <p className="asked-line">{asked.reason}</p>}
      {fields.map((field) => <Entry key={field.id} field={field} question={question} />)}
      {asked?.note && <p className="quiet asked-line">{asked.note}</p>}
      <div className="answers">
        <button className="button main" type="submit" disabled={sending}>{allow}</button>
        {asked?.session && <button type="button" className="button" disabled={sending} aria-describedby={id + "-session"} onClick={decide("session")}>Allow for this session</button>}
        <button type="button" className="button" disabled={sending} onClick={decide("deny")}>{deny}</button>
        {rows.length > 1 && <button type="button" className="button" disabled={sending} onClick={() => approvals.reviewSingly()}>Review one by one</button>}
        {asked?.session && <p id={id + "-session"} className="quiet small covers">For this session: {asked.session}</p>}
      </div>
    </form>
  )
}

const optionOf = (option: string | QuestionOption): QuestionOption => (typeof option === "string" ? { label: option } : option)

// A question suggests answers. A field of a form takes only the ones it lists.
function Entry({ field: { id, question: text, label, type, required = true, options }, question }: { field: Field; question: boolean }) {
  const list = useId(), number = type === "integer" || type === "number", labels = options?.map((option) => optionOf(option).label) ?? []
  return (
    <label className="entry">
      <span>{text || label || id}</span>
      {labels.length > 0 && !question ? <select name={id} required={required} defaultValue=""><option value="">Choose</option>{labels.map((option) => <option key={option}>{option}</option>)}</select> :
        <input name={id} type={number ? "number" : "text"} step={type === "integer" ? 1 : "any"} required={required} autoComplete="off" list={labels.length ? list : undefined} />}
      {/* oxlint-disable-next-line jsx-a11y/control-has-associated-label -- The label is an attribute of the option. */}
      {question && labels.length > 0 && <datalist id={list}>{labels.map((option) => <option key={option} value={option} label={option} />)}</datalist>}
    </label>
  )
}

// Questions of the Orchestrator, one after another. It suggests some answers, and the message box takes any other one.
function InquiryView({ inquiry }: { inquiry: Inquiry }) {
  const app = useApp(), id = useId(), { state, at } = useStore(inquiry.state), { questions } = inquiry.request, asked = questions[at]
  if (!asked) return null
  const { id: key, question, options = [], multiSelect = false } = asked
  return (
    <section aria-labelledby={id}>
      <Title id={id} more={questions.length > 1 ? at + 1 + " of " + questions.length : ""}>{question}</Title>
      <Options key={key} id={id} options={options.map(optionOf)} several={multiSelect} locked={state !== "open"} onAnswer={(text) => {
        inquiry.answer(text)
        app.focusField()
      }}>{at > 0 && <button type="button" className="button" onClick={() => inquiry.back()}>Back</button>}</Options>
    </section>
  )
}

interface OptionsProps {
  id: string
  options: readonly QuestionOption[]
  several: boolean
  locked: boolean
  onAnswer: (text: string) => void
  children: ReactNode
}

// Short answers stand side by side, and those with an explanation below each other.
function Options({ id, options, several, locked, onAnswer, children }: OptionsProps) {
  const [picked, setPicked] = useState<readonly string[]>([]), explained = options.some(({ description, preview }) => description || preview)
  const choose = (label: string) => (several ? setPicked(picked.includes(label) ? picked.filter((other) => other !== label) : [...picked, label]) : onAnswer(label))
  return (
    <div className="answers" role="group" aria-labelledby={id} data-explained={explained || undefined}>
      {options.map(({ label, description, preview }, i) => (
        <button key={label} type="button" disabled={locked} aria-pressed={several ? picked.includes(label) : undefined} className={"button" + (i || several || explained ? "" : " main")} onClick={() => choose(label)}>
          <span>{label}{description && <span className="quiet">{description}</span>}</span>{preview && <span className="mono plain">{preview}</span>}
        </button>
      ))}
      {several && <button type="button" className="button main" disabled={locked || !picked.length} onClick={() => onAnswer(picked.join(", "))}>Answer</button>}
      <button type="button" className="button" disabled={locked} onClick={() => onAnswer("")}>Skip</button>
      {children}
    </div>
  )
}

// A call that the Orchestrator cannot make itself, so another client would.
function HandoffCard() {
  const app = useApp(), { handoffs } = app.session, card = useStore(handoffs.card), id = useId()
  if (!card) return null
  const { ask, entry, title, locked, waiting } = card, { server, operation, resource, recipient, arguments: args } = entry
  const act = (run: () => Promise<void>) => ({ detail }: { detail: number }) => {
    if (handoffs.accepts(detail)) void run().then(app.focusField)
  }
  return (
    <section aria-labelledby={id}>
      <Title id={id} icon={ShieldIcon} more={waiting ? waiting + " more waiting" : ""}>{title}</Title>
      {ask && <>
        <p className="asked-line">{ask.why}</p>
        <pre className="asked" tabIndex={0} role="group" aria-label="Call">{[["Server", server], ["Tool", operation], ["Resource", resource], ["Recipient", recipient], ["Arguments", args]].flatMap(([label, value]) => (value ? [label + ": " + value] : [])).join("\n")}</pre>
        <p className="quiet asked-line">{ask.repeat} {ask.scope}</p>
      </>}
      <div className="answers">
        {ask ? <>
          {ask.clients.map(({ client, name, best }) => <button key={client} type="button" className={best ? "button main" : "button"} disabled={locked} onClick={act(() => handoffs.decide(client))}>Allow {name} once</button>)}
          <button type="button" className="button" disabled={locked} onClick={act(() => handoffs.decide(null))}>Decline</button>
        </> : <button type="button" className="button" disabled={locked} onClick={act(() => handoffs.stop())}>Stop</button>}
      </div>
    </section>
  )
}

// The next message corrects an earlier one.
function Corrects() {
  const app = useApp(), { session } = app, id = useId(), about = useStore(session.correcting)
  if (!about) return null
  return (
    <section aria-labelledby={id}>
      <Title id={id} icon={PencilSimpleIcon}>{about.late ? "The Orchestrator already has this follow-up" : "Correct a message"}</Title>
      <p className="asked-line cut">“{about.earlier}”</p>
      <div className="answers">
        <span className="quiet">Your next message goes out as its correction.</span>
        <Button onClick={() => {
          session.leaveCorrection()
          app.focusField()
        }}>Cancel</Button>
      </div>
    </section>
  )
}

// The Orchestrator passed on the question of an agent. The message box answers it, unless the user wants to write something else.
function AgentQuestion() {
  const app = useApp(), { questions } = app, id = useId(), { open, context } = useStore(questions.state), asked = context ?? open
  if (!asked) return null
  const { row, question, late } = asked
  const act = (run: () => void) => () => {
    run()
    app.focusField()
  }
  return (
    <section aria-labelledby={id}>
      <Title id={id}>{question.text}</Title>
      <div className="answers">
        <span className="quiet">{late ? late + "." : context ? "Your next message answers " + row.title + "." : row.title + " waits for your answer."}</span>
        {context ? <button type="button" className="button" onClick={act(questions.clear)}>Write something else</button> : <button type="button" className="button main" onClick={act(questions.reply)}>Answer</button>}
      </div>
    </section>
  )
}
