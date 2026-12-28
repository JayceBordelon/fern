import { ArrowUUpLeftIcon, CheckIcon, QuestionIcon, WarningCircleIcon } from "@phosphor-icons/react"
import { stateWord } from "../lib/words"
import type { AgentRow } from "../state/agents"

const signs = { ask: QuestionIcon, returned: ArrowUUpLeftIcon, bad: WarningCircleIcon, ok: CheckIcon }

// The state of an agent in words, and how long it has worked. The tooltip also has the time where it does not fit.
export function State({ row, time }: { row: AgentRow; time?: string }) {
  const Sign = signs[row.sign as keyof typeof signs], word = stateWord(row)
  return (
    <span className="state" title={time && `${word}, ${time}`} data-sign={row.sign || undefined} data-state={row.state}>
      {Sign && <Sign size={14} />}<span>{word}</span>{time && <span className="number quiet">{time}</span>}
    </span>
  )
}
