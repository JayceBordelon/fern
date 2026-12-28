// How the grades of a task read. The daemon decides what they mean.
import type { Criterion, TaskRow } from "../bridge/data"

export type Tone = "pass" | "fail" | "recheck" | "return" | "attention"

export interface Grade {
  label: string
  tone?: Tone
  note?: string
  count: string
  words: string
  attempt: string
  showScore: boolean
}

const needsCheck = (criterion: Criterion) => criterion.result === "fail" && !criterion.confirmed && !criterion.stale

// A result ends the agent's turn. Only acceptance puts the task in history.
export function taskState(task: TaskRow | undefined) {
  const state = task?.rubric?.state
  return task?.state === "done" && state && state !== "accepted" && state !== "not_graded" ? "reported" : task?.state
}

function verdict({ state: progress, reason, rubric }: TaskRow): [label: string, tone?: Tone, note?: string] {
  const { state, criteria, returns, changes } = rubric!
  // A first fail on accepted work leaves acceptance in place until the second check.
  if (state === "accepted")
    return criteria.some(needsCheck) ? ["Accepted", "recheck", "Second check due"] : ["Accepted", "pass"]
  if (state === "failed")
    return reason === "Not accepted, attempts used up" ?
      ["Limit reached", "fail", "You decide how to proceed. The failed criteria still block acceptance."] :
      ["Not accepted", "fail", "Confirmed failures block acceptance."]
  if (returns.length && (progress === "in_progress" || progress === "queued")) return ["Returned", "return"]
  if (criteria.some(needsCheck)) return ["Unconfirmed fail", "attention", "A second check decides whether this goes back."]
  if (criteria.some(({ stale, result }) => !stale && result === "unknown"))
    return ["Unknown", "attention", "Missing evidence blocks acceptance."]
  if (state === "grading") return ["Grading"]
  if (criteria.some(({ stale }) => stale)) return ["Outdated", "attention"]
  if (changes.length) return ["Rubric edited", undefined, "Not graded yet."]
  return ["Not graded"]
}

export function grade(task: TaskRow | undefined, attempts = 0): Grade | undefined {
  const rubric = task?.rubric
  if (!rubric || rubric.state === "not_graded") return
  const [label, tone, note] = verdict(task)
  const count = rubric.passed + " of " + rubric.total
  return {
    label, tone, note, count,
    words: count + (rubric.total === 1 ? " criterion passes" : " criteria pass"),
    attempt: task.attempt! > 0 && attempts > 0 ? "Attempt " + task.attempt + " of " + attempts : "",
    showScore: task.state === "done" || rubric.returns.length > 0 || rubric.criteria.some(({ result }) => result),
  }
}

// The result of one criterion, and the tone it has.
export function criterionResult(criterion: Criterion): { text: string; tone?: Tone } {
  const { result, stale } = criterion, pending = needsCheck(criterion)
  const known = { pass: "Pass", fail: "Fail", unknown: "Unknown" }[result as string]
  const text = pending ? "Unconfirmed fail" : known || "Not graded"
  if (stale) return { text: "Outdated · " + text }
  if (!result) return { text }
  return { text, tone: pending || result === "unknown" ? "attention" : (result as Tone) }
}

function priority({ stale, result, confirmed }: Criterion) {
  if (stale || !result) return 3
  if (result === "fail") return confirmed ? 0 : 1
  return result === "unknown" ? 2 : 4
}

// Failures first. While someone reads, `order` keeps the opening order, so new criteria go to the end.
export function orderCriteria(criteria: Criterion[], order: Set<string>) {
  const list = order.size ? criteria : criteria.toSorted((a, b) => priority(a) - priority(b))
  for (const { id } of list) order.add(id)
  const current = new Map(criteria.map((criterion) => [criterion.id, criterion]))
  return [...order].flatMap((id) => current.get(id) ?? [])
}

// The text before and after each edit of the rubric. A later edit's previous text is the new text here.
export function revisions({ changes, criteria }: NonNullable<TaskRow["rubric"]>) {
  return changes.map((change, i) => {
    const { id, action, old } = change
    const next = action === "dropped" ? undefined :
      changes.slice(i + 1).find((later) => later.id === id)?.old ?? criteria.find((criterion) => criterion.id === id)
    return { ...change, next, basisChanged: old?.basis?.kind !== next?.basis?.kind || old?.basis?.text !== next?.basis?.text }
  })
}
