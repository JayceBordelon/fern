import {clean, line} from "./crew.js"
import {element, icon} from "./marks.js"

const unconfirmed = "Unconfirmed fail"
const needsCheck = c => c.result === "fail" && !c.confirmed && !c.stale

// A result ends the agent's turn. Only acceptance puts the task in history.
export function taskState(task) {
  const state = task?.rubric?.state
  return task?.state === "done" && state && state !== "accepted" && state !== "not_graded" ? "reported" : task?.state
}

function verdict(task) {
  const {state,criteria,returns,changes} = task.rubric
  // A first fail on accepted work leaves acceptance in place until the second check.
  if (state === "accepted")
    return criteria.some(needsCheck) ? ["Accepted","recheck","Second check due"] : ["Accepted","pass"]
  if (state === "failed") {
    if (task.reason === "Not accepted, attempts used up")
      return ["Limit reached","fail","You decide how to proceed. The failed criteria still block acceptance."]
    return ["Not accepted","fail","Confirmed failures block acceptance."]
  }
  if (returns.length && (task.state === "in_progress" || task.state === "queued"))
    return ["Returned","return"]
  if (criteria.some(needsCheck))
    return [unconfirmed,"attention","A second check decides whether this goes back."]
  if (criteria.some(c => !c.stale && c.result === "unknown"))
    return ["Unknown","attention","Missing evidence blocks acceptance."]
  if (state === "grading") return ["Grading"]
  if (criteria.some(c => c.stale)) return ["Outdated","attention"]
  if (changes.length) return ["Rubric edited",null,"Not graded yet."]
  return ["Not graded"]
}

export function grade(task,attempts) {
  const rubric = task?.rubric
  if (!rubric || rubric.state === "not_graded") return
  const [label,tone,note] = verdict(task)
  const showScore = task.state === "done" || rubric.returns.length > 0 || rubric.criteria.some(c => c.result)
  const count = rubric.passed+" of "+rubric.total
  const words = count+(rubric.total === 1 ? " criterion passes" : " criteria pass")
  const attempt = task.attempt > 0 && attempts > 0 ? "Attempt "+task.attempt+" of "+attempts : ""
  return {label,tone,note,count,words,attempt,showScore}
}

function recheck(note) {
  const flag = icon("clock")
  flag.classList.add("recheck")
  flag.append(element("span","",note))
  return flag
}

export function score(grade) {
  const row = element("span","rubric-score")
  if (grade.tone) row.dataset.verdict = grade.tone
  const label = element("span","",grade.label)
  if (grade.tone === "recheck") label.append(" ",recheck(grade.note))
  row.append(label,element("b","",grade.count))
  return row
}

const who = id => id === "lead" ? "Orchestrator" : line(id)
function fact(label,text,path) {
  const p = element("p","fact")
  const value = element("span","",clean(text))
  if (path) value.append(" ",element("code","",clean(path)))
  p.append(element("span","",label+" "),value)
  return p
}

function addBasis(parent,label,basis) {
  if (!basis) return
  const {kind,text} = basis
  if (kind === "task") parent.append(fact(label,'Task: "'+text+'"'))
  if (kind === "project") parent.append(fact(label,"Project:",text))
  if (kind === "practice") parent.append(fact(label,"Common practice: "+text))
}

function heading(id,title,by) {
  const head = element("h4")
  head.append(element("code","",line(id)),line(title))
  if (by) head.append(element("span","grader",who(by)))
  return head
}

function priority(c) {
  if (c.stale || !c.result) return 3
  if (c.result === "fail") return c.confirmed ? 0 : 1
  return c.result === "unknown" ? 2 : 4
}

// Keep the opening order while the user reads. Append new IDs and skip dropped ones.
function ordered(criteria,order) {
  if (!order.size) criteria = criteria.slice().sort((a,b) => priority(a)-priority(b))
  const current = new Map()
  for (const c of criteria) {
    order.add(c.id)
    current.set(c.id,c)
  }
  return Array.from(order,id => current.get(id)).filter(Boolean)
}

function criterion(c) {
  const item = element("li")
  const head = heading(c.id,c.area)
  const pending = needsCheck(c)
  const result = pending ? unconfirmed : {pass:"Pass",fail:"Fail",unknown:"Unknown"}[c.result] || "Not graded"
  const status = element("span","verdict")
  if (c.result && !c.stale) {
    status.dataset.verdict = c.result === "unknown" || pending ? "attention" : c.result
    if (c.result !== "unknown") status.append(icon(c.result === "pass" ? "check" : "x"))
  }
  status.append(c.stale ? "Outdated · "+result : result)
  if (c.by) status.append(element("span","grader"," · "+who(c.by)))
  head.append(status)
  item.append(head,element("p","condition",clean(c.pass)))
  addBasis(item,"Basis",c.basis)
  item.append(fact("Check",c.check))
  if (c.evidence) item.append(fact("Evidence",c.evidence))
  if (c.confirmed) {
    item.append(fact("Confirmed",who(c.confirmed.by)+" · "+c.confirmed.evidence))
    if (c.follow_up) item.append(fact("Follow-up",c.follow_up))
  }
  return item
}

function revisions(body,{changes,criteria}) {
  changes.forEach(({id,action,old,by,reason},i) => {
    const entry = element("div","revision")
    entry.append(heading(id,action,by))
    // A later edit's previous text is the new text at this point in history.
    const next = action === "dropped" ? null :
      changes.slice(i+1).find(c => c.id === id)?.old || criteria.find(c => c.id === id)
    const basisChanged = old?.basis?.kind !== next?.basis?.kind || old?.basis?.text !== next?.basis?.text
    for (const [label,c] of [["Previous",old],["New",next]]) {
      if (!c) continue
      entry.append(fact(label,c.pass))
      if (basisChanged) addBasis(entry,label+" basis",c.basis)
      entry.append(fact(label+" check",c.check))
      if (c === old && c.result) entry.append(fact("Previous result",c.result))
      if (c === old && c.evidence) entry.append(fact("Previous evidence",c.evidence))
    }
    entry.append(fact("Reason",reason))
    body.append(entry)
  })
}

export function rubricDetails(body,row,order) {
  const rubric = row.task?.rubric
  if (!rubric) return
  if (rubric.state === "not_graded") {
    const name = rubric.by === "lead" ? "the Orchestrator" : who(rubric.by)
    body.append(element("p","","Not graded, done by "+name+"."))
    return
  }
  const criteria = ordered(rubric.criteria,order)
  const {words,label,tone,note} = row.grade
  const block = element("div","rubric")
  const title = element("h3","","Rubric")
  title.append(element("span","",words))
  const meter = element("div","rubric-meter")
  meter.setAttribute("aria-hidden","true")
  for (const c of criteria) meter.append(element("i",!c.stale && c.result === "pass" ? "passed" : ""))
  const summary = element("p","verdict",label)
  if (tone) summary.dataset.verdict = tone
  if (tone === "recheck") summary.append(" ",recheck(note))
  else if (note) summary.append(element("span",""," · "+note))
  block.append(title,meter,summary)
  if (criteria.some(c => c.stale)) block.append(element("p","","Outdated grades need a new check and do not count."))
  for (const [i,entry] of rubric.returns.entries()) {
    const past = element("div","revision")
    past.append(element("strong","","Return "+(i+1)+" · "+who(entry.agent)))
    for (const {id,follow_up,evidence} of entry.failed) past.append(fact(line(id),follow_up || evidence))
    block.append(past)
  }
  revisions(block,rubric)
  const list = element("ol")
  for (const c of criteria) list.append(criterion(c))
  block.append(list)
  body.append(block)
}
