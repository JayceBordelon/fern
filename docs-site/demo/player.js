// Plays story.json into the interface. The session, the task queue, the rubrics and the agents' mail
// follow the same order and use the same words as session.rs, tasks.rs, rubric.rs and workers.rs in
// cli/src.
import story from "./story.json"
import files from "./files.js"
import {clock, emit, serve} from "./bridge.js"

const $ = id => document.getElementById(id)
const {run, workspace, lead} = story
const harness = model => model.startsWith("claude") ? "claude" : model.startsWith("gpt") ? "codex" : "agy"
const branch = agent => "fern/"+run+"/"+agent
const seconds = text => [...text.matchAll(/([\d.]+)(ms|h|m|s)/g)]
  .reduce((sum,[,n,unit]) => sum+n*{ms:1,s:1e3,m:6e4,h:36e5}[unit],0)

let seq = 0, rows = 0, turn = null, turns = 0, items = 0, context = 18200
let time = 0, hold = null, asked = false, guest = null, approval = null, standin = false, touched = -1e9
let over = false, referred = "", answer = "", stream = null, typing = null
// Mail the Orchestrator has not read yet, and messages of the visitor that wait for it.
let letters = [], waiting = [], flight = null, listed = JSON.stringify([null,[]])
const tasks = new Map(), agents = new Map(), questions = new Map(), rounds = {}

// The script as one list on one clock.
const script = []
let length = 0
for (const {lasts, beats} of story.chapters) {
  for (const [at, verb, ...args] of beats) script.push({at:(length+at)*1000,verb,args})
  length += lasts
}
script.sort((a,b) => a.at-b.at)
let next = 0

// What the daemon tells the window: rows of the conversation and events that it does not store.
const tell = (type, data) => emit("session-event",{type,...data})
const add = (type, data) => tell(type,{seq:++rows,...data})
function begin(row) {
  turn = {at:Date.now()}
  context += 5400
  written = 0
  add("turn",{id:"turn-"+(++turns),at_ms:turn.at,text:"",images:0,...lead,...row})
  usage(0)
  tell("progress",{phase:"thinking"})
}
let written = 0
function usage(more) {
  written += more
  if (turn) add("usage",{input:context,output:Math.round(written)})
}
// A turn the visitor stopped comes back the way it does after background work.
function ensure() {
  if (!turn) begin({from:"background"})
}
function rest(status = "completed") {
  finish()
  if (turn) add("done",{status,ms:Date.now()-turn.at,accepted:true})
  turn = null
}
function tool(item, ms = 0) {
  ensure()
  finish()
  const id = "tool-"+(++items), during = turn
  context += 900
  add("item",{item:{id,role:"activity",status:"inProgress",...item}})
  const end = (status = "completed", durationMs) => {
    if (turn !== during) return
    add("item",{item:{id,role:"activity",status,...durationMs && {durationMs},...status === "completed" && item.kind === "commandExecution" && {exitCode:0}}})
    usage(60)
    tell("progress",{phase:"thinking"})
  }
  if (ms) setTimeout(end,ms)
  return end
}
const fern = (name, target) => tool({kind:"mcpToolCall",text:"mcp__fern__"+name,target},260)

// Text arrives in pieces of a few letters, faster than anyone reads and slower than at once.
function say(text) {
  ensure()
  finish()
  tell("progress",{phase:"writing"})
  stream = {id:"text-"+(++items),text,at:0,sent:0}
}
function write(ms) {
  if (!stream) return
  stream.at += ms*.16
  const to = Math.min(stream.text.length,Math.floor(stream.at))
  if (to-stream.sent < 4 && to < stream.text.length) return
  const text = stream.text.slice(stream.sent,to)
  if (text) tell("delta",{id:stream.id,text})
  written += text.length/3.6
  stream.sent = to
  if (to === stream.text.length) stream = null
  usage(0)
}
function finish() {
  if (stream) write(1e6)
}

// Rows and mail, as the daemon sends them.
const row = (kind, data) => emit("live-row",{[kind]:{run_id:run,...data}})
// The Event log in Settings has every event and message without its text.
let log = []
const record = item => log.push({ts_ms:Date.now(),...item})
function event(agent_id, kind) {
  const {model} = story.agents[agent_id], data = {agent_id,kind,...kind === "agent_end" && {ok:true},seq:++seq}
  row("event",data)
  record({...data,model,harness:harness(model)})
}
function mail(message) {
  const msg = {seq:++seq,...message}, {from, to, kind, status} = msg
  record({seq,kind,status,agent_id:from !== "lead" ? from : to === "*" ? "main" : to})
  emit("live-msg",{run,replay:false,msg})
  // Claude reads what comes during a turn between two steps. The rest starts the next one.
  if (to === "lead" && !turn) letters.push({from,kind,status:status ?? null})
  return msg.seq
}

function task(id, change) {
  const known = tasks.get(id)
  const data = Object.assign(known || {},change)
  tasks.set(id,data)
  row("task",{task_id:id,...data})
}
// The next agent of a task. Whoever queues or retries the task names its model and effort.
const upcoming = name => Object.keys(story.agents).find(id => story.agents[id].task === name && !agents.has(id))
function choice(name) {
  const {model, effort} = story.agents[upcoming(name)]
  return {model,effort}
}
function queue(ids, by = "lead", parent = null) {
  for (const id of ids) {
    const {title, kind, role, brief, after = [], rubric} = story.tasks[id]
    task(id,{title,kind,role,brief,after,created_by:by,chosen_by:by,parent_task_id:parent,position:tasks.size,
      state:"queued",held:false,claimed_by:null,...choice(id),attempt:0,reason:null,result:null,rubric:rubric ? fresh(rubric) : null})
  }
  dispatch()
}
// Work with a branch of its own waits for its merge. Everything else shares a folder.
const writes = id => /^(implement|long)/.test(tasks.get(id).kind)

// The rubric of a task is between the Orchestrator and the user. A fail counts once a second look
// confirms it, and whatever an agent does afterwards needs new grades.
const now = (c, result) => c.result === result && !c.stale
const failed = ({criteria}) => criteria.filter(c => now(c,"fail") && c.confirmed)
const accepted = ({state, rubric}) => state === "done" && (!rubric || rubric.state === "accepted")
function settle(rubric) {
  const {state:before, criteria} = rubric, passed = criteria.filter(c => now(c,"pass")).length
  const doubted = before === "accepted" ? criteria.filter(c => now(c,"fail") && !c.confirmed).length : 0
  const state = passed+doubted === criteria.length ? "accepted" : failed(rubric).length ? "failed" :
    criteria.some(c => c.result && !c.stale) ? "grading" : "open"
  return {...rubric,state,passed,total:criteria.length}
}
const fresh = rows => settle({criteria:rows.map(([id, area, pass, check, kind, text]) => ({id,area,pass,check,
  basis:{kind,text},result:null,evidence:null,by:null,confirmed:null,follow_up:null,stale:false})),changes:[],returns:[],graded_ms:null})
function graded(rubric, grades) {
  const criteria = rubric.criteria.map(c => {
    const [, result, evidence, by = "lead", follow_up = null] = grades.find(([id]) => id === c.id) || []
    if (!result) return c
    if (result === "fail" && now(c,"fail")) return {...c,confirmed:{by,evidence},follow_up}
    return {...c,result,evidence,by,confirmed:null,follow_up:null,stale:false}
  })
  return settle({...rubric,criteria,graded_ms:Date.now()})
}
function worked({claimed_by:agent, attempt, rubric}) {
  const back = failed(rubric).map(({id, area, confirmed:{evidence}, follow_up}) => ({id,area,evidence,follow_up}))
  const returns = back.length ? [...rubric.returns,{agent,model:story.agents[agent].model,branch:branch(agent),attempt,at_ms:Date.now(),failed:back}] : rubric.returns
  return settle({...rubric,returns,criteria:rubric.criteria.map(c => ({...c,stale:!!c.result}))})
}
// What the Orchestrator reads below the result of finished work.
function ungraded(id, {passed, total, criteria}) {
  const names = criteria.map(c => c.id).join(", "), old = criteria[0].stale
  return id+" is not accepted, "+passed+" of "+total+" pass. "+(old ? "The agent has worked on since "+names+
    " was graded. Repeat each check on the work as it is now."+criteria.map(({id, area, pass, check, result, evidence}) =>
      "\n- "+id+" ("+area+"): "+pass+" Check: "+check+"\n  Outdated "+result+": "+evidence).join("")+"\n" : "Not graded: "+names+".")+
    " Call task_grade with only the task for its criteria and the rules."
}

// Starts what nothing holds back, one agent after the other, and says why the rest waits.
let starting = false
function dispatch() {
  let ready
  for (const [id, t] of tasks) {
    if (t.state !== "queued") continue
    const after = t.after.map(id => [id,tasks.get(id)]), names = is => after.filter(([,t]) => is(t)).map(([id]) => id).join(", ")
    const open = names(t => t.state !== "done"), undecided = names(t => t.state === "done" && !accepted(t))
    const reason = t.held ? "Held for review" : open ? "After "+open+(undecided && ", "+undecided) :
      undecided ? "After "+undecided+(t.created_by === "lead" ? " is accepted" : "") : "Ready"
    if (reason === "Ready") ready ||= id
    if (reason !== t.reason) task(id,{reason})
  }
  if (!ready || starting) return
  starting = true
  start(upcoming(ready))
  setTimeout(() => {
    starting = false
    dispatch()
  },300)
}
function start(id) {
  const {task:name, model, effort} = story.agents[id]
  const {attempt, created_by, title, role} = tasks.get(name)
  const {defaultEffort} = window.fernModels.find(m => m.id === model)
  agents.set(id,{steps:story.agents[id].steps,step:0})
  files.show(id,0)
  row("agent",{agent_id:id,task_id:name,parent_id:created_by,title,role,model,effort,harness:harness(model),
    effort_source:effort === defaultEffort ? "default" : "explicit",access:"full",workspace:writes(name) ? "own" : "shared"})
  task(name,{state:"in_progress",claimed_by:id,reason:null,attempt:attempt+1})
  event(id,"agent_start")
}
function end(id) {
  const {task:name} = story.agents[id], {result} = agents.get(id), {created_by, rubric} = tasks.get(name)
  const said = result || story.agents[id].result
  if (agents.get(id).woken) files.next(id)
  step(id,true)
  task(name,{state:"done",result:said,reason:rubric && "Not accepted yet"})
  event(id,"agent_end")
  mail({from:id,to:created_by,kind:"done",status:"idle",task:name,text:said+(rubric ? "\n\n"+ungraded(name,rubric) : "")})
  dispatch()
}
function step(id, last) {
  const agent = agents.get(id), total = agent.steps.length
  const done = last ? total : Math.min(agent.step++,total-1)
  files.show(id,done/total)
  row("milestone",{agent_id:id,done,total,label:agent.steps[Math.min(done,total-1)]})
}
// Mail to a finished agent wakes it and opens its task again.
function wake(id) {
  const {task:name, again} = story.agents[id], known = tasks.get(name)
  if (known.state !== "done") return
  agents.set(id,{...again,step:0,woken:true})
  task(name,{state:"in_progress",result:null,reason:null,rubric:worked(known)})
  event(id,"agent_start")
}

// What the person in the story does. The visitor goes first: the story leaves a control alone while
// they use it, and closes only what it opened itself.
const mine = {}
let newest = ""
const idle = ms => clock.now-touched > ms
const busy = () => !idle(4000)
const under = node => node.matches(":hover")
// Scrolls on the demo's clock, to a place that can still move. The app puts a card back in place with
// every event, and that would end the browser's own smooth scroll halfway.
let glide = null
function scroll(node, to) {
  glide = {node,to,from:node.scrollTop,part:matchMedia("(prefers-reduced-motion: reduce)").matches ? 1 : 0}
}
function slide(ms) {
  if (!glide) return
  const {node, from, to} = glide, part = glide.part = Math.min(1,glide.part+ms/450)
  if (!busy()) node.scrollTop = from+(to()-from)*part*part*(3-2*part)
  if (part === 1 || busy()) glide = null
}
function press(ms) {
  // A visitor who writes first gets an answer first.
  if (!typing || guest || turn) return
  const input = $("message"), {text} = typing
  const enter = value => {
    input.value = value
    input.dispatchEvent(new Event("input",{bubbles:true}))
  }
  // The visitor's own words stay until they send them or leave them alone for a while.
  if (input.value !== text.slice(0,typing.sent)) {
    if (input.value && idle(15000)) enter("")
    typing.at = typing.sent = 0
    return
  }
  typing.at += ms/24
  const to = Math.min(text.length,Math.floor(typing.at))
  if (to > typing.sent) enter(text.slice(0,typing.sent = to))
  if (typing.at < text.length+6) return
  typing = null
  standin = true
  $("composer").requestSubmit()
}

const verbs = {
  // The story waits until this or the visitor's own answer has left the message box.
  prompt(text) {
    typing = {text,at:0,sent:0}
    hold = () => !asked
  },
  // A message of the user has started its turn already. Mail starts one here.
  turn() {
    hold = () => {
      if (guest) return true
      if (!turn) begin(letters.length ? {from:"agents",cause:letters} : {from:"background"})
      letters = []
      asked = false
      return false
    }
  },
  rest:() => rest(),
  say:(text, declined) => say(approval?.declined && declined || text),
  plan(done) {
    ensure()
    add("plan",{steps:story.plan.map((step,i) => ({step,status:i < done ? "completed" : i === done ? "inProgress" : "pending"}))})
  },
  run(text, takes, real) {
    const ms = seconds(takes)
    if (ms > 1e4) clock.pass(ms-real*1000,real*1000)
    const end = tool({kind:"commandExecution",text})
    setTimeout(() => end("completed",ms),real*1000)
  },
  read:target => void tool({kind:"read",text:"Read",target},220),
  grep:(target, path) => void tool({kind:"grep",text:"Grep",target,args:[["Pattern",target],["Path",path]]},320),
  merge(id) {
    verbs.run("git merge --no-ff "+branch(id),"400ms",.4)
  },
  guide:name => void fern(name),
  queue(ids) {
    fern("task_queue",story.tasks[ids[0]].title)
    queue(ids)
  },
  release(ids) {
    ids.forEach((id,i) => setTimeout(() => {
      const {brief, added} = story.tasks[id]
      fern("task_release",id)
      task(id,{held:false,...added && {brief:brief+"\n"+added}})
      dispatch()
    },i*300))
  },
  // The grades of a task come in the order of the story.
  grade(name) {
    fern("task_grade",name)
    const round = rounds[name] = (rounds[name] ?? -1)+1
    const rubric = graded(tasks.get(name).rubric,story.grades[name][round]), {state} = rubric
    task(name,{rubric,reason:state === "accepted" ? null : "Not accepted yet"})
    if (state === "accepted" && writes(name)) for (const [id, t] of tasks) {
      if (t.state === "queued" && t.after.includes(name)) t.held = true
    }
    dispatch()
  },
  retry(name) {
    fern("task_retry",name)
    task(name,{state:"queued",...choice(name),result:null,rubric:worked(tasks.get(name)),claimed_by:null})
    dispatch()
  },
  tell(to, text) {
    fern("worker_send",text)
    const recipients = [...tasks.values()].filter(t => t.state === "in_progress").map(t => t.claimed_by)
    mail({from:"lead",to,kind:"note",text,recipients})
  },
  spawn(id, ids) {
    files.show(id,1)
    queue(ids,id,story.agents[id].task)
  },
  park(id) {
    const count = [...tasks.values()].filter(t => t.created_by === id && t.state !== "done").length
    row("worker_state",{agent_id:id,state:"waiting",reason:"Waiting on "+count+" child task"+(count === 1 ? "" : "s")})
  },
  resume(id) {
    files.next(id)
    row("worker_state",{agent_id:id,state:"working"})
  },
  step:id => step(id),
  finish:id => end(id),
  mail(from, to, kind, text) {
    newest = text
    const re = kind === "answer" ? questions.get(to) : undefined
    const sent = mail({from,to,kind,text,...re && {re}})
    if (kind === "question") questions.set(from,sent)
    if (kind === "note" && to !== "lead") wake(to)
  },
  // A person who reads brings the newest message into view, or another part of the card.
  glance(part) {
    const card = $("card")
    if (busy() || card.hidden || !mine.card) return
    scroll(card,() => {
      const node = part ? card.querySelector(part) : [...card.querySelectorAll("section")].find(({textContent}) => textContent.includes(newest))
      // The app draws what is new with its next frame.
      if (!node) return card.scrollTop
      const box = card.getBoundingClientRect(), {top, bottom} = node.getBoundingClientRect()
      return Math.max(0,card.scrollTop+Math.min(bottom-box.bottom+14,top-box.top-14))
    })
  },
  ask(from, text) {
    questions.set(from,mail({from,to:"lead",kind:"question",text}))
  },
  refer(id) {
    fern("refer_to_user",id)
    const text = script.find(({verb, args}) => verb === "ask" && args[0] === id).args[1]
    referred = id
    emit("live-msg",{run,replay:false,msg:{seq:questions.get(id),from:id,to:"lead",kind:"question",text,referred:true}})
  },
  reply(id, text) {
    let waited = 0
    hold = ms => {
      if (asked || answer) return false
      if (typing || standin || (waited += ms) < 600 || busy() || $("message").value && !idle(15000)) return true
      document.querySelector("#question .ask")?.click()
      typing = {text,at:-15,sent:0}
      return true
    }
  },
  answer(id, text) {
    fern("worker_send",id)
    mail({from:"lead",to:id,kind:"answer",re:questions.get(id),text:answer ? "The user says: "+answer : text})
  },
  approve(command, takes, real) {
    const request = ++items, end = tool({kind:"commandExecution",text:command})
    let waited = 0
    approval = {request,choice:null}
    tell("approval",{request,kind:"command",command,reason:"Opens a pull request on GitHub."})
    hold = ms => {
      if (approval.choice === null) {
        if (turn && idle(1500)) waited += ms
        if (waited > 3600) {
          waited = 0
          document.querySelector("#prompt-box .positive")?.click()
        }
        return true
      }
      const allowed = approval.choice
      approval = {declined:!allowed}
      if (allowed) setTimeout(() => end("completed",seconds(takes)),real*1000)
      else end("declined")
      return false
    }
  },
  show(agent, path) {
    mine.file = $("viewer").hidden
    fern("show",path)
    tell("view_request",{request:{agent,path,view:"diff"}})
  },
  // A person who reads the change moves on to the new code.
  scroll() {
    const code = document.querySelector("#viewer .viewer-document")
    if (code && mine.file) scroll(code,() => code.scrollHeight-code.clientHeight)
  },
  hide() {
    if (mine.file && !$("viewer").hidden && !under($("viewer"))) $("viewer-toggle").click()
    mine.file = false
  },
  // On a phone the agents live in a drawer, which a person opens when there is something to see.
  drawer(open) {
    const {body} = document
    if (innerWidth >= 820 || busy() || body.hasAttribute("data-overlay") === open || !open && !mine.drawer) return
    $("sidebar-toggle").click()
    mine.drawer = open
  },
  open(name) {
    if (busy() || !$("card").hidden && !mine.card) return
    document.querySelector(".node[data-key="+name+"]")?.click()
    mine.card = true
  },
  shut() {
    if (mine.card && !$("card").hidden && !under($("card"))) $("close-card").click()
    mine.card = false
  },
  end() {
    over = true
  }
}

// A visitor who writes gets an answer that is true. Then the story goes on.
const honest = "This demo follows a script, so I can’t act on that here. In the app I would."
function attend(ms) {
  if (!guest || (guest.left -= ms) > 0) return
  if (!guest.said) {
    guest.said = true
    guest.left = 1400
    say(honest)
  } else {
    if (guest.own) rest()
    guest = null
  }
}
// The Orchestrator gets a message as a turn of its own or inside the running one.
function receive({id, text, own}) {
  const alone = !turn
  if (alone) begin({id,text,from:"user"})
  else add("said",{id,text,images:0})
  if (own) asked = true
  else if (referred) {
    // The answer goes to the agent in the visitor's own words.
    answer = text.split("\n\n").at(-1).trim()
    typing = null
    asked = alone
  } else guest = {left:900,own:alone || guest?.own}
  referred = ""
}
// What waits leaves when it can, by the rules of cli/src/session/queue.rs.
function flow() {
  const next = waiting.find(message => !message.paused), blocked = approval?.choice === null
  if (next && !flight && !next.editing && !blocked && !turn?.stopping) {
    if (turn) {
      flight = next
      setTimeout(leave,240,next)
    } else leave(next)
  }
  const hold = !waiting.length ? null : !next ? "stopped" : next === flight ? "steering" : next.editing ? "editing" : blocked ? "approval" : "busy"
  const list = waiting.map(message => {
    const {id, at_ms, text} = message
    return {id,at_ms,text,images:0,status:message === flight ? "steering" : "queued"}
  })
  if (listed === (listed = JSON.stringify([hold,list]))) return
  tell("waiting",{items:list,hold})
}
function leave(message) {
  flight = null
  waiting = waiting.filter(other => other !== message)
  receive(message)
}
function cut() {
  stream = guest = null
  if (approval?.choice === null) decide(false)
  rest("interrupted")
}
function halt() {
  const stopped = turn
  if (!stopped || stopped.stopping) return
  stopped.stopping = true
  setTimeout(() => turn === stopped && cut(),160)
}
function decide(allow) {
  tell("resolved",{request:approval.request})
  approval.choice = allow
}

// What the window asks of the daemon. A refusal has a code and a sentence, as there.
const no = (code, message, more) => ({code,message,...more})
const client = () => ({...lead,driver:harness(lead.model),workspace})
function held(id) {
  const message = waiting.find(message => message.id === id && message !== flight)
  if (!message) throw no("gone","The Orchestrator already has this message.")
  return message
}
const ops = {
  send({id, text, now}) {
    waiting[now ? "unshift" : "push"]({id,text,at_ms:Date.now(),own:standin})
    standin = false
    if (now) halt()
  },
  stop() {
    if (!turn) throw no("gone","The turn has ended.")
    for (const message of waiting) message.paused = true
    halt()
  },
  answer({request, allow}) {
    if (approval?.request !== request || approval.choice !== null) throw no("gone","The request has ended.")
    decide(!!allow)
  },
  edit({id, text, cancel}) {
    const message = held(id)
    if (text) message.text = text
    message.editing = !text && !cancel
  },
  remove({id}) {
    const message = held(id)
    waiting = waiting.filter(other => other !== message)
  },
  resume() {
    for (const message of waiting) message.paused = false
  },
  route({model = lead.model, effort = lead.effort}) {
    if (turn) throw no("busy","The model and the workspace can change only between turns.")
    Object.assign(lead,{model,effort})
    tell("route",client())
  },
  replace() {
    if (turn) cut()
    const client = {claude:"Claude Code",codex:"Codex",agy:"Antigravity"}[harness(lead.model)]
    add("note",{text:client+" was stopped. The next message resumes its session in a new process. Agents keep running."})
  },
  restart() {
    const {length} = waiting
    if (turn) throw no("busy","A turn is running. Stop it first.")
    if (length) throw no("busy",length === 1 ? "1 message waits. Send or remove it first." : length+" messages wait. Send or remove them first.")
    const open = state => [...tasks].filter(([,task]) => task.state === state)
    const agents = [...open("in_progress").map(([,{claimed_by:id, title}]) => ({id,title,state:id === referred ? "waiting" : "working"})),
      ...open("queued").map(([id,{title}]) => ({id,title,state:"queued"}))]
    if (agents.length) throw no("agents","Finish or cancel these first.",{agents})
    over = "again"
  }
}

// What Settings asks of this computer. Refusals come as a sentence, as in the app.
function local({area, body:{op, query = "", after = 0}}) {
  if (area === "memory") return /^(save|confirm|settings|reset|forget)$/.test(op) ?
    {refused:{message:"This demo keeps no notes. Fern Desktop does."}} : {}
  if (op === "export") throw "This demo cannot save files. Fern Desktop can."
  if (op === "delete") log = []
  return {items:log.filter(({seq, ts_ms, ...item}) => seq > after && query.toLowerCase().split(/\s+/)
    .every(word => Object.values(item).join(" ").toLowerCase().includes(word))).slice(0,40)}
}

// What keeps the computer awake, in the words of cli/src/awake.rs. The sidebar has the count.
let lid = "open"
function awake({mode}) {
  lid = mode || lid
  const agents = parseInt($("running").textContent)
  const work = [turn && "Orchestrator",agents && agents+(agents === 1 ? " agent" : " agents")].filter(Boolean).join(" and ")
  const state = lid === "off" ? "Off. Agents pause while the Mac sleeps." : !work ? "Nothing is running. The Mac can sleep."
    : (lid === "closed" ? "Awake, also with the lid closed: " : "Awake: ")+work+" working."
  return {mode:lid,lid:true,state}
}

serve({
  chat_info:() => ({models:window.fernModels,workspace:null,problem:null,handoff:{declined:"",reply:""}}),
  session_open:() => tell("session",{run,...client(),draft:"",rows:[],more:false,empty:true}),
  session({body:{op, ...body}}) {
    ops[op]?.(body)
    flow()
    return {}
  },
  follow:({run}) => void setTimeout(() => {
    emit("live-connection",{run,status:"live"})
    row("queue",{paused:null,attempts:3})
  },60),
  choose_workspace:() => workspace,
  local_data:local,
  open_page:({page}) => void window.open("https://fern-agent.com/"+page,"_blank","noopener"),
  discover_connections:({harness}) => ({harness,servers:[],workers:{claude:"full",codex:"none",agy:"all"}[harness]}),
  awake,
  results:({on = true}) => ({on}),
  recent_failures:() => [],
  code_files:({author}) => files.list(author),
  code_preview:({author, path, side}) => files.read(author,path,side),
  view_load({request:{agent, path, view}}) {
    const text = files.read(agent,path,view === "diff" ? "diff" : "file")
    return {kind:view === "diff" ? "diff" : "text",text,path,title:path.split("/").at(-1),agent,reveal:false}
  }
})

export const state = {
  get time() { return time/1000 },
  get length() { return length },
  get over() { return over },
  // How long the visitor has done nothing, and whether they left something open.
  get idle() { return clock.now-touched },
  get kept() {
    return !!document.querySelector("dialog[open]") || !$("card").hidden && !mine.card || !$("viewer").hidden && !mine.file
  }
}
export function touch({type, target, key = ""}) {
  touched = clock.now
  if (type === "pointermove" || !target.closest) return
  clock.land()
  if (target.closest("#card,.node")) mine.card = false
  if (target.closest("#viewer,#viewer-toggle")) mine.file = false
  if (target.closest("#sidebar-toggle")) mine.drawer = false
  // The first key of the visitor clears what the story was typing.
  if (target === $("message") && typing?.sent && key.length === 1) {
    target.value = ""
    typing.at = typing.sent = 0
  }
}
export function tick(ms) {
  clock.advance(ms)
  press(ms)
  slide(ms)
  write(ms)
  attend(ms)
  flow()
  if (guest) return
  if (hold) {
    if (hold(ms)) return
    hold = null
  }
  time += ms
  while (!hold && next < script.length && script[next].at <= time) {
    const {verb, args} = script[next++]
    verbs[verb](...args)
  }
}
