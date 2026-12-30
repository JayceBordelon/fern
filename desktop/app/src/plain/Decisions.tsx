import { useState, type FormEvent } from "react"
import type { Field, Prompt } from "../bridge/data"
import { inquiryAnswer, type Inquiry, type Review } from "../state/approvals"
import { useStore } from "../state/use"
import { useApp } from "./app"

// What waits for the user, in the place where they write.
export function Decisions() {
  const { session, questions, reference, openReference, viewer } = useApp()
  const review = useStore(session.approvals.review), { open } = useStore(questions.state), href = useStore(reference), { offer } = useStore(viewer.state)
  return (
    <>
      {review && <Approval key={review.entry.request} review={review} />}
      <Handoff />
      {open && (
        <section aria-label="Question of an agent">
          <p>{open.row.role} {open.row.id} asks: {open.question.text}</p>
          <button type="button" onClick={() => {
            questions.reply()
            session.composer.field?.focus()
          }}>Reply</button>
        </section>
      )}
      {offer && (
        <p>{offer.label} is ready to read. <button type="button" onClick={() => void viewer.accept()}>Open</button> <button type="button" onClick={viewer.decline}>Not now</button></p>
      )}
      {href && (
        <section aria-label="Open a page">
          <p>Open {href} in your browser?</p>
          <button type="button" onClick={() => void openReference(true)}>Open</button> <button type="button" onClick={() => void openReference(false)}>Cancel</button>
        </section>
      )}
    </>
  )
}

const what = (entry: Prompt) => (entry.type === "questions" ? [] : [entry.command, entry.path, entry.reason, entry.note].filter(Boolean))
const filled = (form: HTMLFormElement) => Object.fromEntries([...new FormData(form)].map(([id, value]) => [id, String(value)]))

function Approval({ review: { entry, title, status, fields, question, deny, allow, sending } }: { review: Review }) {
  const { approvals } = useApp().session
  const decide = (choice: "deny" | "once" | "session") => ({ detail }: { detail: number }) => {
    if (approvals.accepts(detail)) void approvals.decide(choice)
  }
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (approvals.accepts(1)) void approvals.decide("once", filled(event.currentTarget))
  }
  return (
    <form id="approval" aria-label={title} onSubmit={submit}>
      <h2>{title}</h2>
      {what(entry).map((text, i) => <pre key={i}>{text}</pre>)}
      {fields.map((field) => <Entry key={field.id} field={field} question={question} />)}
      <button type="button" disabled={sending} onClick={decide("deny")}>{deny}</button>
      {entry.type === "approval" && entry.session && <button type="button" disabled={sending} title={entry.session} onClick={decide("session")}>Allow for this session</button>}
      <button disabled={sending}>{allow}</button> <small>{status}</small>
    </form>
  )
}

const optionOf = (option: NonNullable<Field["options"]>[number]) => (typeof option === "string" ? option : option.label)

function Entry({ field: { id, question: text, label, type, required = true, options = [] }, question }: { field: Field; question: boolean }) {
  const kind = type === "integer" || type === "number" ? "number" : "text"
  return (
    <label>
      {text || label || id}{" "}
      {options.length && !question ? <select name={id} required={required}>{options.map((option) => <option key={optionOf(option)}>{optionOf(option)}</option>)}</select> :
        <input name={id} type={kind} step={type === "integer" ? 1 : "any"} required={required} autoComplete="off" list={"choices-" + id} />}
      {question && <datalist id={"choices-" + id}>{options.map((option) => <option key={optionOf(option)} value={optionOf(option)} />)}</datalist>}
    </label>
  )
}

function Handoff() {
  const { handoffs } = useApp().session, card = useStore(handoffs.card)
  if (!card) return null
  const { ask, entry, title, locked } = card
  return (
    <section aria-label={title}>
      <h2>{title}</h2>
      {ask && <><p>{ask.why}</p><pre>{[entry.server, entry.operation, entry.resource, entry.recipient, entry.arguments].filter(Boolean).join("\n")}</pre><p>{ask.repeat} {ask.scope}</p></>}
      {ask ? <>
        <button type="button" disabled={locked} onClick={({ detail }) => void (handoffs.accepts(detail) && handoffs.decide(null))}>Decline</button>
        {ask.clients.map(({ client, name }) => (
          <button key={client} type="button" disabled={locked} onClick={({ detail }) => void (handoffs.accepts(detail) && handoffs.decide(client))}>Allow {name} once</button>
        ))}
      </> : <button type="button" disabled={locked} onClick={({ detail }) => void (handoffs.accepts(detail) && handoffs.stop())}>Stop</button>}
    </section>
  )
}

// Questions of Claude, with one choice or several and an answer of one's own.
export function InquiryForm({ inquiry }: { inquiry: Inquiry }) {
  const { state, answers, problem } = useStore(inquiry.state), { questions } = inquiry.request
  const [picked, setPicked] = useState<Record<string, string[]>>({}), [other, setOther] = useState<Record<string, string>>({})
  if (state === "answered" || state === "closed")
    return <article><p>{questions.map(({ id, question }) => question + " " + (answers[id] ?? "No answer")).join("\n")}</p></article>
  const submit = (skip: boolean) =>
    inquiry.submit(Object.fromEntries(questions.flatMap(({ id }) => {
      const answer = inquiryAnswer(picked[id] ?? [], other[id] ?? "")
      return answer ? [[id, answer]] : []
    })), skip)
  return (
    <form aria-label="Questions" onSubmit={(event) => {
      event.preventDefault()
      void submit(false)
    }}>
      {questions.map(({ id, question, options = [], multiSelect }) => (
        <fieldset key={id} disabled={state === "sending"}>
          <legend>{question}</legend>
          {options.map((option) => {
            const value = optionOf(option), chosen = picked[id] ?? []
            return (
              <label key={value}>
                <input type={multiSelect ? "checkbox" : "radio"} name={"answer-" + id} checked={chosen.includes(value)} onChange={({ target }) =>
                  setPicked({ ...picked, [id]: !multiSelect ? [value] : target.checked ? [...chosen, value] : chosen.filter((one) => one !== value) })} /> {value}
              </label>
            )
          })}
          <input aria-label={"Other answer for " + question} placeholder="Your answer" maxLength={4096} value={other[id] ?? ""} onChange={({ target }) => {
            setOther({ ...other, [id]: target.value })
            if (!multiSelect && target.value.trim()) setPicked({ ...picked, [id]: [] })
          }} />
        </fieldset>
      ))}
      {problem && <p role="alert">{problem}</p>}
      <button type="button" onClick={() => void submit(true)}>Skip</button> <button>Reply</button>
    </form>
  )
}
