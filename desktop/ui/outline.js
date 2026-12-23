import {clean, family, line, modelName, roleName} from "./crew.js"
import {grade, taskState} from "./rubric.js"

const over = ["done","cancelled","stopped","ended"]
export const closed = row => over.includes(row.state)
export const busy = row => row.state === "working" || row.state === "starting"

function identity(row, model, harness) {
  row.family = model ? family(model) : "pending"
  row.model = modelName(model) || "No model chosen"
  row.via = model?.startsWith("agy:") || (harness === "agy" && row.family !== "gemini")
}

// Tasks from Fern 1.0.2 and earlier name nobody, and can show an effort that Fern raised itself.
function choice(by, effort, source) {
  const why = {default:"the model's default",climbed:"raised after a failure"}[source]
  return [by && "Model chosen by " + (by === "lead" ? "the Orchestrator" : by),
    effort && effort + " effort" + (why ? " (" + why + ")" : "")]
}

function queuedReason(task, tasks, paused) {
  if (task.reason) return line(task.reason)
  if (paused) return "Paused"
  if (task.held) return "Held for review"
  const after = task.after?.filter(id => taskState(tasks.get(id)) !== "done")
  return after?.length ? "After " + after.join(", ") : "Ready"
}

function status(row, children) {
  if (row.key === "lead" && !children.length) return "No tasks yet"
  if (row.questionCount > 1) return "Waiting · "+row.questionCount+" questions"
  if (row.asked) return "Waiting · Asked " + (row.asked === "lead" ? "Orchestrator" : row.asked)
  if (row.state === "working") return row.key === "lead" ? "Working" : "In progress"
  if (row.state === "waiting") {
    const count = children.filter(child => !closed(child)).length
    const reason = row.reason || (count ? count + " child task" + (count === 1 ? "" : "s") : row.say)
    if (!reason) return "Waiting for an update"
    if (/^waiting\b/i.test(reason)) return "W" + reason.slice(1)
    return "Waiting on " + reason.replace(/^(on|for)\s+/i,"").replace(/^(\d+) (tasks?)$/, "$1 child $2")
  }
  return row.state[0].toUpperCase() + row.state.slice(1)
}

// Join in two passes. Neither the agent snapshot nor an old attempt owns the
// position of a task. In particular, a creator can claim several of its own.
export function outline(view) {
  const {lead, tasks, queue, workers, connection} = view
  const root = {key:"lead", agent:"lead", role:"Orchestrator", title:"Orchestrator",
    state:lead.state, choice:choice(null,lead.effort), children:[]}
  identity(root,lead.model,lead.harness)
  const nodes = new Map([[root.key,root]])
  const agents = new Map([[root.agent,root]])
  const roster = new Map(workers.map(w => [w.id,w]))
  const assigned = new Map(workers.filter(w => w.task).map(w => [w.task,w]))
  const paused = line(queue?.paused)
  function add(task, worker) {
    const agent = task ? task.state === "queued" ? null : task.claimed_by || worker?.id : worker.id
    const self = agent === "lead"
    const sub = !task && worker.alias.startsWith("s")
    const id = self ? task.task_id : agent && (worker?.alias || agent)
    const key = task?.task_id || worker.id
    const role = self ? root.role : worker?.name && worker.name !== "Agent" ? worker.name :
      roleName({role:task?.role || task?.kind},sub ? "Subagent" : "Agent")
    let state = taskState(task) || worker.state || "starting"
    if (state === "in_progress") {
      state = self ? "working" : ["waiting","offline","working"].includes(worker?.state) ? worker.state : "starting"
      if (connection === "disconnected") state = "offline"
    }
    // Nobody cancelled it.
    if (state === "cancelled" && task.reason === "Interrupted by a restart") state = "ended"
    const questions = worker?.question && !closed({state}) && state !== "failed" ? [...worker.questions.values()] : []
    const asked = questions[0] && (questions[0].peer || "lead")
    if (asked) state = "waiting"
    const result = clean(task?.result || worker?.reply?.text,16384)
    const row = {key,agent,id:id || key,role,sub,state,asked,children:[],task,grade:grade(task,queue?.attempts),
      title:line(task?.title || worker?.title,16384) || role,
      questionCount:questions.length,questionText:questions.map(q => q.text).join(" · "),
      brief:clean(task?.brief,16384),result,progress:worker?.progress?.join("/"),
      reason:state === "queued" ? queuedReason(task,tasks,paused) : line(task?.reason || worker?.reason),
      say:worker?.say, step:worker?.step, cost:worker?.cost, choice:choice(task?.chosen_by,worker?.effort || task?.effort,worker?.effortSource),
      access:worker?.access ?? (task?.full_access == null ? "" : task.full_access ? "full" : "limited"),
      workspace:worker?.workspace || task?.workspace,
      position:task?.position ?? worker?.order ?? 0}
    identity(row,self ? lead.model : worker?.model || task?.model,self ? lead.harness : worker?.harness)
    nodes.set(key,row)
    if (agent && (!agents.has(agent) || worker?.task === key)) agents.set(agent,row)
  }
  for (const task of tasks.values()) {
    const worker = task.claimed_by ? roster.get(task.claimed_by) : assigned.get(task.task_id)
    add(task,task.state === "queued" ? null : worker)
  }
  for (const worker of workers) {
    if (!agents.has(worker.id) && !worker.task) add(null,worker)
  }
  for (const row of nodes.values()) {
    if (row === root) continue
    const parent = row.task ? nodes.get(row.task.parent_task_id) : agents.get(roster.get(row.agent).parent)
    row.parent = parent && parent !== row ? parent : root
    row.parent.children.push(row)
  }
  function visit(row,depth) {
    row.depth = depth
    if (row.sub && row.family === "pending") {
      const {family,model,via} = row.parent
      Object.assign(row,{family,model,via,inherited:true})
    }
    row.children.sort((a,b) => Number(a.sub) - Number(b.sub) || a.position - b.position)
    for (const child of row.children) visit(child,depth+1)
    row.nested = row.children.flatMap(child => [child,...child.nested])
    row.status = row.state === "done" && row.grade ? row.grade.label : status(row,row.children)
    row.extra = row.state === "done" && row.grade ? "" : closed(row) || row.state === "failed" ? line(row.reason || row.result,90) :
      row.state === "queued" ? row.reason : ""
  }
  visit(root,0)
  const active = [...agents.values()].filter(row => row !== root && !closed(row))
  const running = active.filter(row => !row.sub && busy(row))
  const all = root.nested
  return {root,nodes,agents,all,running,paused,count:active.length,
    // The queue counts for a live daemon only. Without one the rows know better.
    slots:connection === "live" ? queue?.running ?? running.length : running.length, queued:all.filter(t => t.state === "queued").length,
    done:all.filter(t => t.state === "done").length, finished:all.filter(closed).length}
}

export function branches(root, {folded,history,extra}, hold = new Set()) {
  const list = []
  function settled(row) {
    return closed(row) && !hold.has(row.key) && row.children.every(settled)
  }
  function walk(row) {
    row.folded = folded.has(row.key) && !!row.children.length
    list.push(row)
    if (row.folded) return
    const past = row.children.filter(settled)
    const pending = row.children.filter(child => child.state === "queued")
    function group(type,title,expanded,done,recheck) {
      list.push({type,key:type+"-"+row.key,parent:row,depth:row.depth+1,title,expanded,done,recheck})
    }
    const show = history.has(row.key)
    let counted = false
    for (const child of row.children) {
      if (past.includes(child)) {
        if (!counted) {
          const results = past.flatMap(t => [t,...t.nested])
          const summary = over.flatMap(state => {
            const count = results.filter(t => t.state === state).length
            return count ? [count+" "+state] : []
          })
          const check = show ? null : results.find(t => t.grade?.tone === "recheck")
          group("history",summary.join(" · "),show,results.some(t => t.state === "done"),check?.grade.note)
          counted = true
        }
        if (!show) continue
      }
      if (pending.length > 6 && pending.indexOf(child) >= 5) {
        const open = extra.has(row.key)
        if (pending[5] === child) group("more","+"+(pending.length-5)+" queued",open)
        if (!open) continue
      }
      walk(child)
    }
  }
  walk(root)
  return list
}

// Route by ancestry, even when one endpoint is in a folded branch. Share
// edges in a broadcast and never treat a common ancestor as a recipient.
export function route(message, agents, visible) {
  const locate = id => {
    let row = agents.get(id)
    while (row && !visible.has(row.key)) row = row.parent
    return row
  }
  const from = locate(message.from)
  if (!from) return null
  const ends = new Set([from.key]), paths = [], seen = new Set()
  const chain = row => row ? [...chain(row.parent),row] : []
  const start = chain(from)
  const targets = [message.to].flat().map(locate).filter(Boolean)
  if (!targets.length) return null
  for (const to of targets.sort((a,b) => a.depth-b.depth)) {
    if (ends.has(to.key)) continue
    ends.add(to.key)
    const finish = chain(to)
    let fork = 0
    while (start[fork+1] && start[fork+1] === finish[fork+1]) fork++
    const up = start.slice(fork).reverse(), down = finish.slice(fork+1)
    const path = up.concat(down)
    while (path.length > 1 && seen.has(path[1].key)) path.shift()
    for (const item of path) seen.add(item.key)
    paths.push({keys:path.map(row => row.key),peer:up.length > 1 && !!down.length})
  }
  return {ends,paths}
}
