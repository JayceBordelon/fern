import "./mark.css"
import type { AgentRow } from "../state/agents"

// The round mark of an agent. Its rim shows the state, and how far the work is.
export function Mark({ row: { title, state, sign, share }, size }: { row: Pick<AgentRow, "title" | "state" | "sign" | "share">; size: number }) {
  const middle = size / 2, radius = middle - 1, works = state === "working" || state === "waiting" || sign === "grading"
  return (
    <span className="mark" data-state={state} data-sign={sign || undefined} style={{ width: size, height: size }} aria-hidden>
      <svg width={size} height={size}>
        <circle className="rim" cx={middle} cy={middle} r={radius} />
        {works && sign !== "ask" && (
          <circle className="arc" cx={middle} cy={middle} r={radius} pathLength={100} strokeDasharray={`${share * 100} 100`} transform={`rotate(-90 ${middle} ${middle})`} />
        )}
      </svg>
      {title[0]}
    </span>
  )
}
