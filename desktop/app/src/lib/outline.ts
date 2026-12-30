// The tree of agents and tasks: who works for whom, in which order, and what each row says.
import type { LiveStatus, QueueRow, TaskRow } from "../bridge/data"
import type { Agent } from "./crew"
import { family, modelName, roleName, type Family } from "./models"
import { grade, taskState, type Grade } from "./rubric"
import { clean, line } from "./text"

const over = ["done", "cancelled", "stopped", "ended"]
export const closed = (row: { state: string }) => over.includes(row.state)

export interface Node {
  key: string
  // Whoever works on it. A queued task has nobody yet.
  agent?: string | null
  id?: string
  role: string
  // A helper that an agent started by itself, without a task.
  sub?: boolean
  title: string
  state: string
  // Who has to answer its first open question.
  asked?: string
  questionCount?: number
  children: Node[]
  // Everything below it, in the order of the tree.
  nested: Node[]
  parent?: Node
  depth: number
  task?: TaskRow
  grade?: Grade
  family: Family | "pending"
  model: string
  // Its own model, or nothing as long as nobody has said which one that is.
  runs: string
  // Reached through Antigravity.
  via: boolean
  // How its model and effort were chosen.
  choice: string[]
  brief?: string
  result?: string
  progress?: string
  reason?: string
  say?: string
  step?: string
  cost?: number | null
  access?: string
  workspace?: string
  position: number
  // When it began, and when it was over.
  since: number
  ended: number
  // What it says about its state.
  status: string
}

export interface Lead {
  state: string
  model?: string
  harness?: string
  effort?: string
}

export interface OutlineView {
  lead: Lead
  tasks: Map<string, TaskRow>
  queue: QueueRow | null
  workers: Agent[]
  connection: LiveStatus
}

const identity = (model?: string, harness?: string) => {
  const known: Node["family"] = model ? family(model) : "pending"
  return {
    family: known, model: modelName(model) || "No model chosen", runs: modelName(model),
    via: !!model?.startsWith("agy:") || (harness === "agy" && known !== "gemini"),
  }
}

// A child of an agent has no task, so nobody is named.
function choice(by?: string | null, effort?: string, source?: string) {
  return [by && "Model chosen by " + (by === "lead" ? "the Orchestrator" : by), effort && effort + " effort" + (source === "default" ? " (the model's default)" : "")]
    .filter((part) => !!part) as string[]
}

function queuedReason(task: TaskRow, tasks: Map<string, TaskRow>, paused: string) {
  if (task.reason) return line(task.reason)
  if (paused) return "Paused"
  if (task.held) return "Held for review"
  const after = task.after?.filter((id) => taskState(tasks.get(id)) !== "done")
  return after?.length ? "After " + after.join(", ") : "Ready"
}

function status(row: Node) {
  const { key, state, asked, questionCount = 0, children } = row
  if (key === "lead" && !children.length) return "No tasks yet"
  if (questionCount > 1) return "Waiting · " + questionCount + " questions"
  if (asked) return "Waiting · Asked " + (asked === "lead" ? "Orchestrator" : asked)
  if (state === "working") return key === "lead" ? "Working" : "In progress"
  if (state === "waiting") {
    const count = children.filter((child) => !closed(child)).length
    const reason = row.reason || (count ? count + " child task" + (count === 1 ? "" : "s") : row.say)
    if (!reason) return "Waiting for an update"
    if (/^waiting\b/i.test(reason)) return "W" + reason.slice(1)
    return "Waiting on " + reason.replace(/^(on|for)\s+/i, "").replace(/^(\d+) (tasks?)$/, "$1 child $2")
  }
  return state[0]!.toUpperCase() + state.slice(1)
}

export type Outline = ReturnType<typeof outline>

// Join in two passes. Neither the list of agents nor an old attempt owns the position of a task. In
// particular, a creator can claim several of its own.
export function outline({ lead, tasks, queue, workers, connection }: OutlineView) {
  const root: Node = {
    key: "lead", agent: "lead", role: "Orchestrator", title: "Orchestrator", state: lead.state, choice: choice(null, lead.effort),
    children: [], nested: [], depth: 0, position: 0, since: 0, ended: 0, status: "", ...identity(lead.model, lead.harness),
  }
  const nodes = new Map([[root.key, root]]), agents = new Map([["lead", root]])
  const roster = new Map(workers.map((worker) => [worker.id, worker]))
  const assigned = new Map(workers.filter(({ task }) => task).map((worker) => [worker.task!, worker]))
  const paused = line(queue?.paused)

  function add(task: TaskRow | undefined, worker: Agent | undefined) {
    const agent = task ? (task.state === "queued" ? null : task.claimed_by || worker?.id) : worker!.id
    const self = agent === "lead", sub = !task && worker!.alias.startsWith("s")
    const key = task?.task_id || worker!.id
    const role = self ? root.role : worker?.name && worker.name !== "Agent" ? worker.name :
      roleName({ role: task?.role || task?.kind }, sub ? "Subagent" : "Agent")
    let state = taskState(task) || worker!.state || "starting"
    if (state === "in_progress") {
      const known = worker?.state
      state = self ? "working" : known === "waiting" || known === "offline" || known === "working" ? known : "starting"
      if (connection === "disconnected") state = "offline"
    }
    // Nobody cancelled it.
    if (state === "cancelled" && task!.reason === "Interrupted by a restart") state = "ended"
    const questions = worker?.question && !closed({ state }) && state !== "failed" ? [...worker.questions.values()] : []
    const asked = questions[0] && (questions[0].peer || "lead")
    if (asked) state = "waiting"
    const row: Node = {
      key, agent, id: (self ? task!.task_id : agent && (worker?.alias || agent)) || key, role, sub, state, asked,
      children: [], nested: [], depth: 0, task, grade: grade(task, queue?.attempts),
      title: line(task?.title || worker?.title, 16384) || role,
      questionCount: questions.length,
      brief: clean(task?.brief, 16384), result: clean(task?.result || worker?.reply?.text, 16384),
      progress: worker?.progress?.join("/"),
      reason: state === "queued" ? queuedReason(task!, tasks, paused) : line(task?.reason || worker?.reason),
      say: worker?.say, step: worker?.step, cost: worker?.cost,
      choice: choice(task?.chosen_by, worker?.effort || task?.effort, worker?.effortSource),
      access: worker?.access ?? (task?.full_access == null ? "" : task.full_access ? "full" : "limited"),
      workspace: worker?.workspace || task?.workspace,
      position: task?.position ?? worker?.order ?? 0, since: task?.created_ms ?? worker?.since ?? 0,
      ended: task?.finished_ms ?? worker?.changed ?? 0, status: "",
      ...identity(self ? lead.model : worker?.model || task?.model, self ? lead.harness : worker?.harness),
    }
    nodes.set(key, row)
    if (agent && (!agents.has(agent) || worker?.task === key)) agents.set(agent, row)
  }
  for (const task of tasks.values())
    add(task, task.state === "queued" ? undefined : task.claimed_by ? roster.get(task.claimed_by) : assigned.get(task.task_id))
  for (const worker of workers) if (!agents.has(worker.id) && !worker.task) add(undefined, worker)
  for (const row of nodes.values()) {
    if (row === root) continue
    const parent = row.task ? nodes.get(row.task.parent_task_id!) : agents.get(roster.get(row.agent!)!.parent!)
    row.parent = parent && parent !== row ? parent : root
    row.parent.children.push(row)
  }

  function visit(row: Node, depth: number) {
    row.depth = depth
    if (row.sub && row.family === "pending") {
      const { family, model, via } = row.parent!
      Object.assign(row, { family, model, via })
    }
    row.children.sort((a, b) => Number(a.sub) - Number(b.sub) || a.position - b.position)
    for (const child of row.children) visit(child, depth + 1)
    row.nested = row.children.flatMap((child) => [child, ...child.nested])
    row.status = (row.state === "done" && row.grade?.label) || status(row)
  }
  visit(root, 0)
  return { nodes, agents, all: root.nested, paused }
}

// A place in the tree, for the way of a message.
export interface Stop {
  key: string
  depth: number
  parent?: Stop
}

export interface Route {
  // The keys of the rows at both ends. The sender is the first.
  ends: Set<string>
  // One path for each recipient, over the rows between. A peer path goes up and down again.
  paths: { keys: string[]; peer: boolean }[]
}

// Route by ancestry, even when one endpoint is in a folded branch. A broadcast shares its edges and never
// treats a common ancestor as a recipient.
export function route(
  message: { from: string; to: string | string[] },
  agents: ReadonlyMap<string, Stop>,
  visible: { has(key: string): boolean },
): Route | null {
  const locate = (id: string) => {
    let row: Stop | undefined = agents.get(id)
    while (row && !visible.has(row.key)) row = row.parent
    return row
  }
  const from = locate(message.from)
  if (!from) return null
  const ends = new Set([from.key]), paths: Route["paths"] = [], seen = new Set<string>()
  const chain = (row?: Stop): Stop[] => (row ? [...chain(row.parent), row] : [])
  const start = chain(from), targets = [message.to].flat().flatMap((id) => locate(id) ?? [])
  if (!targets.length) return null
  for (const to of targets.sort((a, b) => a.depth - b.depth)) {
    if (ends.has(to.key)) continue
    ends.add(to.key)
    const finish = chain(to)
    let fork = 0
    while (start[fork + 1] && start[fork + 1] === finish[fork + 1]) fork++
    const up = start.slice(fork).reverse(), down = finish.slice(fork + 1), path = up.concat(down)
    while (path.length > 1 && seen.has(path[1]!.key)) path.shift()
    for (const { key } of path) seen.add(key)
    paths.push({ keys: path.map(({ key }) => key), peer: up.length > 1 && !!down.length })
  }
  return { ends, paths }
}
