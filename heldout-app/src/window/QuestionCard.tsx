import { ArrowUpIcon } from "@phosphor-icons/react"
import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react"
import { useStore } from "@app/state/use"
import { Mark } from "../parts/Mark"
import { IconButton } from "../parts/Button"
import { useApp } from "../state/app"
import type { Chat, Question } from "../state/chat"

// What needs the user. It takes its own room, so it never lies over a text.
export function QuestionCard({ chat }: { chat: Chat }) {
  const question = useStore(chat.question)
  return question && <Card key={question.text} chat={chat} question={question} />
}

function Card({ chat, question: { agent, kind, text, why, options } }: { chat: Chat; question: Question }) {
  const app = useApp(), row = useStore(chat.agents.get(agent)!.row), [own, setOwn] = useState(""), id = useId(), failed = kind === "failure"
  const first = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    app.focusAnswer = () => first.current?.focus()
    return () => {
      app.focusAnswer = () => {}
    }
  }, [app])
  const answer = () => {
    if (!own.trim()) return
    chat.answer(own.trim())
    app.focusField()
  }
  // Escape leaves an answer that was only begun. It must not stop the agents.
  const leave = (event: KeyboardEvent) => {
    if (event.key !== "Escape") return
    event.preventDefault()
    setOwn("")
    app.focusField()
  }
  return (
    <section className="question" data-kind={kind} aria-labelledby={id}>
      <header>
        <Mark row={row} size={20} /><b>{row.title}</b><span className="question-word">{failed ? "failed" : "asks you"}</span>
      </header>
      <h2 id={id}>{text}</h2>
      <p className="quiet">{why}</p>
      <form onSubmit={(event) => {
        event.preventDefault()
        answer()
      }}>
        {options.map((option, i) => <button key={option} ref={i ? undefined : first} type="button" className={i ? "button" : "button main"} onClick={() => {
          chat.answer(option)
          app.focusField()
        }}>{option}</button>)}
        <span className="own">
          <input value={own} onChange={(event) => setOwn(event.target.value)} onKeyDown={leave} aria-label={failed ? "Tell the agent what to change" : "Another answer"} placeholder={failed ? "Or tell it what to change" : "Or write another answer"} />
          <IconButton label="Send answer" side="top" icon={ArrowUpIcon} type="submit" disabled={!own.trim()} />
        </span>
      </form>
    </section>
  )
}
