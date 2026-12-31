import type { ReactNode } from "react"
import type { Criterion } from "../bridge/data"
import { criterionResult, orderCriteria, revisions } from "../lib/rubric"
import { count } from "../lib/words"
import { Sign } from "../parts/Sign"
import { useStore } from "../state/use"
import { useApp } from "./app"

const signs = { pass: "finished", fail: "failed", attention: "asks", recheck: "asks", return: "returned" } as const

// The report opens below the names, which can be the last thing in view.
const show = (report: HTMLElement | null) => report?.scrollIntoView({ block: "nearest" })

// Everything known about one task: who worked on it, what it was, how it ended, how it was graded and what it changed.
export function TaskReport({ task }: { task: string }) {
  const { agents, editor } = useApp(), label = useStore(editor.label), node = useStore(agents.outline)?.nodes.get(task)
  if (!node) return <p className="quiet note">Nothing is stored about this task any more.</p>
  const { agent, title, role, id, model, via, choice, access, workspace, cost, status, brief, result, reason, grade, task: row } = node, rubric = row?.rubric
  const letters = agent ? agents.letters(agent) : []
  return (
    <section className="report" aria-label={"Report about " + title} ref={show}>
      <p>{[status, role, id, model, via && "via Antigravity"].filter(Boolean).join(" · ")}</p>
      <p className="quiet">{[...choice, access && access + " access", cost != null && "about $" + cost.toFixed(cost < 0.01 ? 4 : 2)].filter(Boolean).join(" · ")}</p>
      {brief && <Part title="Task">{brief}</Part>}
      {result && <Part title="Result">{result}</Part>}
      {reason && reason !== result && <Part title="Reason">{reason}</Part>}
      {row?.folder && <Part title="Worktree">Kept. {row.folder}</Part>}
      {rubric && rubric.criteria.length > 0 && (
        <div>
          <h3>Criteria{grade && <span className="quiet"> {[grade.label, grade.words, grade.attempt].filter(Boolean).join(" · ")}</span>}</h3>
          {grade?.note && <p>{grade.note}</p>}
          <ul role="list" className="branches">{orderCriteria(rubric.criteria, new Set()).map((criterion) => <li key={criterion.id}><Criterium criterion={criterion} /></li>)}</ul>
          {rubric.returns.length > 0 && <p className="quiet">Sent back {count(rubric.returns.length, "time")}: {rubric.returns.map(({ failed }) => failed.map((check) => check.follow_up || check.id).join(", ")).join(". ")}</p>}
          {revisions(rubric).map(({ id: changed, action, by, reason: why, old, next }, i) => (
            <p key={i} className="quiet">{[changed + " " + action + " by " + (by === "lead" ? "the Orchestrator" : by), why, old?.pass && "Before: " + old.pass, next?.pass && "Now: " + next.pass].filter(Boolean).join(". ")}</p>
          ))}
        </div>
      )}
      {letters.length > 0 && <div><h3>Messages</h3><ul role="list">{letters.map(({ kind, from, to, text }, i) => (
        <li key={i} className="plain"><span className="quiet">{kind}, {from} to {to}:</span> {text}</li>
      ))}</ul></div>}
      {agent && agent !== "lead" && workspace !== "shared" && <button type="button" className="button" onClick={() => void editor.open({ author: agent })}>{label}</button>}
    </section>
  )
}

const Part = ({ title, children }: { title: string; children: ReactNode }) => <div><h3>{title}</h3><p className="plain">{children}</p></div>

function Criterium({ criterion }: { criterion: Criterion }) {
  const { id, pass, check, evidence, basis, confirmed, follow_up: next } = criterion, { text, tone } = criterionResult(criterion)
  return (
    <>
      <p className="criterion"><Sign state={tone ? signs[tone] : "queued"} /><span>{pass || id} <span className="quiet">{text}</span></span></p>
      <p className="quiet plain">{[check && "Check: " + check, evidence && "Evidence: " + evidence, confirmed && "Confirmed: " + confirmed.evidence, next && "Next: " + next, basis && "Basis: " + basis.text].filter(Boolean).join("\n")}</p>
    </>
  )
}
