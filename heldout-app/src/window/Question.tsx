import { useStore } from "@app/state/use"
import { useApp } from "../state/app"
import type { Chat } from "../state/chat"

// The answers that the Orchestrator suggests to its question. The message box takes any other one.
export function Answers({ chat }: { chat: Chat }) {
  const app = useApp(), question = useStore(chat.question)
  if (!question) return null
  return (
    <div className="answers" role="group" aria-label="Suggested answers">
      {question.options.map((option, i) => <button key={option} type="button" className={i ? "button" : "button main"} onClick={() => {
        chat.send(option)
        app.focusField()
      }}>{option}</button>)}
    </div>
  )
}
