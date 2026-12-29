import { QuestionIcon } from "@phosphor-icons/react"
import { useId } from "react"
import { useStore } from "@app/state/use"
import { useApp } from "../state/app"
import type { Chat } from "../state/chat"
import "./ask.css"

// The oldest open question, until the user answers it. The Orchestrator suggests some answers, and the message box takes any
// other one.
export function Ask({ chat }: { chat: Chat }) {
  const app = useApp(), id = useId(), questions = useStore(chat.questions), [question] = questions
  return (
    <>
      <p role="status">
        {question && <span className="ask"><QuestionIcon size={16} /><span id={id}>{question.text}</span>{questions.length > 1 && <span className="quiet small number">1 of {questions.length}</span>}</span>}
      </p>
      {question && (
        <div className="answers" role="group" aria-labelledby={id}>
          {question.options.map((option, i) => <button key={option} type="button" className={i ? "button" : "button main"} onClick={() => {
            chat.send(option)
            app.focusField()
          }}>{option}</button>)}
        </div>
      )}
    </>
  )
}
