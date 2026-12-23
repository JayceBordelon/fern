import assert from "node:assert/strict"
import {test} from "node:test"
import {readFileSync} from "node:fs"
import {Crew} from "../ui/crew.js"
import {outline,branches,route} from "../ui/outline.js"
import {branchPreferences,columns} from "../ui/layout.js"
import {createTree} from "../ui/tree.js"
import {viewerLink} from "../ui/markdown.js"
import {fakeDom} from "./fake-dom.mjs"

const run = "r7"
const lead = {state:"working",model:"claude-opus-5-6"}
const task = (n,extra) => ({task:{run_id:run,task_id:"t"+n,position:n,title:"Task "+n,
  state:"in_progress",claimed_by:"w"+n,created_by:"lead",...extra}})
const agent = (n,extra) => ({agent:{run_id:run,agent_id:"w"+n,task_id:"t"+n,
  role:"implementer",model:"claude-sonnet-5-6",...extra}})
const view = crew => ({...crew.view(),lead})
const list = rows => rows.map(row => row.key)
function store() {
  const map = new Map()
  globalThis.localStorage = {getItem:key => map.get(key),setItem:(key,value) => map.set(key,value)}
}

test("Rows join in either order, with assigned, waiting and inherited identities counted once",() => {
  const input = [task(1),task(3,{parent_task_id:"t1",created_by:"w1"}),
    task(2,{position:0,state:"queued",claimed_by:null,after:["t1"]}),agent(1),
    agent(3,{model:"agy:claude-opus-5-5"}),{agent:{run_id:run,agent_id:"a01",parent_id:"w3"}},
    {queue:{run_id:run,paused:null,running:7}}]
  for (const rows of [input,[...input].reverse()]) {
    const crew = new Crew(run)
    for (const row of rows) crew.row(row,{replay:true})
    crew.row({event:{run_id:run,agent_id:"w1",kind:"agent_start"}})
    crew.row({event:{run_id:run,agent_id:"a01",kind:"agent_start"}})
    crew.row({worker_state:{run_id:run,agent_id:"w1",state:"waiting",reason:"CI"}})
    assert.equal(crew.row(task(4,{run_id:"r8"})),null)
    const data = outline(view(crew))
    assert.deepEqual(list(data.all),["t2","t1","t3","a01"])
    assert.equal(data.count,3)
    assert.equal(data.queued,1)
    assert.equal(data.slots,7)
    assert.equal(data.nodes.get("t2").extra,"After t1")
    assert.equal(data.nodes.get("t1").status,"Waiting on CI")
    const sub = data.nodes.get("a01")
    assert.equal(sub.id,"s1")
    assert.equal(sub.depth,3)
    assert.equal(sub.model,"Opus 5.5")
    assert.ok(sub.inherited && sub.via)
    assert.deepEqual(list(data.running),["t3"])
  }
})

test("A subagent that never reports a start stays out of the tree and the count",() => {
  const crew = new Crew(run)
  const rows = () => list(outline(view(crew)).all)
  for (const row of [task(1),agent(1),{agent:{run_id:run,agent_id:"a01",model:"claude-haiku-5-5"}},
    {event:{run_id:run,agent_id:"a01",kind:"usage",estimated_usd:.001}}]) crew.row(row)
  assert.deepEqual(rows(),["t1"])
  assert.equal(outline(view(crew)).count,1)
  crew.row({event:{run_id:run,agent_id:"a01",kind:"agent_start"}})
  assert.deepEqual(rows(),["t1","a01"])
  crew.row({event:{run_id:run,agent_id:"a01",kind:"agent_end",ok:1}})
  assert.equal(outline(view(crew)).count,1)
})

test("Helpers cut off with their worker stop, even through a follow-up, and a late end corrects them",() => {
  const crew = new Crew(run)
  const helper = {agent:{run_id:run,agent_id:"a01",parent_id:"w1"}}
  const nested = {agent:{run_id:run,agent_id:"a02",parent_id:"a01"}}
  let seq = 0
  const event = (agent_id,kind,extra) => crew.row({event:{run_id:run,agent_id,kind,seq:++seq,...extra}})
  const states = () => ["a01","a02"].map(id => outline(view(crew)).nodes.get(id).state)
  for (const row of [task(1),agent(1),helper,nested]) crew.row(row)
  for (const id of ["w1","a01","a02"]) event(id,"agent_start")
  assert.deepEqual(states(),["working","working"])
  event("w1","agent_end",{ok:0})
  assert.deepEqual(states(),["stopped","stopped"])
  event("a01","agent_end",{ok:1})
  assert.deepEqual(states(),["done","stopped"])
  event("w1","agent_start")
  assert.deepEqual(states(),["done","stopped"])
  crew.row(agent(2,{parent_id:"w1"}))
  event("w2","agent_start")
  event("w1","agent_end",{ok:1})
  assert.equal(crew.workers.get("w2").state,"working")
})

test("One element and avatar survive pickup, late data, result, retry and a follow-up",t => {
  store()
  const {node} = fakeDom()
  const crew = new Crew(run)
  const tree = createTree({})
  t.after(() => tree.reset(""))
  function update(row) {
    crew.row(row)
    tree.render(view(crew))
    return node("tree").all("node").find(el => el.dataset.key === "t1")
  }
  const queued = task(1,{state:"queued",claimed_by:null,role:"writer"})
  const initial = update(queued), face = initial.find("face")
  assert.match(initial.textContent,/No model chosen/)
  for (const [row,state] of [
    [task(1),"starting"],[agent(1),"starting"],
    [{event:{run_id:run,agent_id:"w1",kind:"agent_start"}},"working"],
    [task(1,{state:"failed",reason:"Launch failed"}),"failed"],
    [queued,"queued"],[task(1,{claimed_by:"w2",title:"Renamed"}),"starting"],
    [agent(2,{task_id:"t1"}),"starting"],[task(1,{claimed_by:"w2",state:"done"}),"done"],
    [task(1,{claimed_by:"w2"}),"starting"]]) {
    const current = update(row)
    assert.equal(current,initial)
    assert.equal(current.find("face"),face)
    assert.equal(current.dataset.state,state)
    assert.equal(node("tree").all("node").length,2)
  }
})

test("An agent says who chose its model, and what set its effort only when that is known",() => {
  for (const [chosen_by,source,expected] of [
    ["lead","explicit",["Model chosen by the Orchestrator","high effort"]],
    ["w2","default",["Model chosen by w2","high effort (the model's default)"]],
    [null,"climbed",["high effort (raised after a failure)"]],
    [undefined,undefined,["high effort"]]]) {
    const crew = new Crew(run)
    crew.row(task(1,{chosen_by}))
    crew.row(agent(1,{effort:"high",effort_source:source}))
    assert.deepEqual(outline(view(crew)).nodes.get("t1").choice.filter(Boolean),expected)
  }
})

test("Parent and Orchestrator claims retain the task id without adding agents",() => {
  const crew = new Crew(run)
  for (const row of [task(1),agent(1),task(2,{claimed_by:"lead"}),task(3,{claimed_by:"w1",
    parent_task_id:"t1",created_by:"w1"})]) crew.row(row)
  const {agents,count,nodes} = outline(view(crew))
  assert.equal(count,1)
  assert.equal(agents.get("w1").key,"t1")
  assert.equal(nodes.get("t2").role,"Orchestrator")
  assert.equal(nodes.get("t3").role,"Coder")
  assert.equal(nodes.get("t3").parent.key,"t1")
})

test("Persist branch and queue disclosures separately per run, including hidden pickups and history",() => {
  store()
  const crew = new Crew(run)
  crew.row(task(1))
  const child = {parent_task_id:"t1",created_by:"w1"}
  for (const n of Array.from({length:9},(_,i) => i+2)) crew.row(task(n,{...child,state:"queued",claimed_by:null}))
  const prefs = branchPreferences(run)
  const rows = (settings = prefs) => branches(outline(view(crew)).root,settings)
  assert.equal(rows().at(-1).title,"+4 queued")
  crew.row(task(9,child))
  assert.equal(rows().at(-1).key,"t9")
  prefs.folded.add("t1")
  prefs.extra.add("t1")
  prefs.save()
  assert.deepEqual(list(rows(branchPreferences(run))),["lead","t1"])
  assert.equal(rows(branchPreferences("r8")).at(-2).title,"+3 queued")
  prefs.folded.clear()
  assert.deepEqual(list(rows()).slice(-3),["t8","t9","t10"])
  crew.row(task(8,{...child,state:"done",result:"Passed"}))
  crew.row(task(9,{...child,state:"cancelled"}))
  crew.row(task(12,{parent_task_id:"t8",state:"stopped"}))
  crew.row(task(10,{...child,state:"cancelled",reason:"Interrupted by a restart"}))
  assert.equal(rows().find(r => r.type === "history").title,"1 done · 1 cancelled · 1 stopped · 1 ended")
  prefs.history.add("t1")
  assert.equal(rows().find(r => r.key === "t8").result,"Passed")
  const ended = rows().find(r => r.key === "t10")
  assert.equal(ended.status+" · "+ended.extra,"Ended · Interrupted by a restart")
})

test("An unsettled descendant keeps finished parents in place and the queue explains pauses",() => {
  store()
  const crew = new Crew(run)
  for (const row of [task(1,{state:"done"}),task(2,{parent_task_id:"t1",state:"failed"}),
    task(3,{state:"queued",claimed_by:null}),{queue:{run_id:run,running:0,paused:"Start limit"}}]) crew.row(row)
  const data = outline(view(crew))
  assert.equal(data.paused,"Start limit")
  assert.equal(data.queued,1)
  assert.equal(data.done,1)
  assert.deepEqual(list(branches(data.root,branchPreferences(run))),["lead","t1","t2","t3"])
})

test("Trace both directions through the actual fork and light a hidden endpoint's visible ancestor",() => {
  const crew = new Crew(run)
  for (const row of [task(1),task(2),task(3,{parent_task_id:"t1"}),task(4,{parent_task_id:"t1"}),
    task(5,{parent_task_id:"t3"})]) crew.row(row)
  const {agents,nodes} = outline(view(crew))
  function path(from,to) {
    return route({from,to},agents,nodes)
  }
  assert.deepEqual(path("w1","w5").paths[0].keys,["t1","t3","t5"])
  assert.deepEqual(path("w5","w1").paths[0].keys,["t5","t3","t1"])
  const peer = path("w4","w5")
  assert.deepEqual(peer.paths,[{keys:["t4","t1","t3","t5"],peer:true}])
  assert.deepEqual([...peer.ends],["t4","t5"])
  const broadcast = path("lead",["w1","w3","w4","w5"])
  assert.deepEqual(broadcast.paths.map(p => p.keys),[["lead","t1"],["t1","t3"],["t1","t4"],["t3","t5"]])
  assert.deepEqual(path("lead",["w5","w3","w4","w1"]).paths,broadcast.paths)
  nodes.delete("t5")
  assert.deepEqual([...path("w4","w5").ends],["t4","t3"])
})

test("Columns reserve chat and treat temporary sizes and the sheet as transient",() => {
  const open = {open:true}, wide = {...open,wide:true}
  for (const [width,side,view] of [[1440,328,560],[1024,280,360],[960,240,360]]) {
    assert.equal(columns(width,{},open).side,side)
    assert.equal(columns(width,{},open).view,view)
    assert.equal(columns(width,{},wide).view,width-412)
  }
  const prefs = {side:405,view:555}
  assert.equal(columns(980,prefs,open).side,260)
  assert.equal(columns(959,prefs,open).side,52)
  assert.ok(columns(580,prefs,open).sheet)
  assert.ok(columns(580,prefs,{},true).overlay)
  assert.equal(columns(1440,prefs,open).side,405)
  assert.equal(columns(1440,prefs,open).view,555)
})

test("Workspace references use the viewer's decoded paths and source coordinates",() => {
  assert.deepEqual(viewerLink("src/main.rs#L4-L8"),{path:"src/main.rs",line:4,endLine:8})
  assert.deepEqual(viewerLink("file:///src/main.rs:22:1"),{path:"/src/main.rs",line:22})
})

test("A referral updates the original question in place and cannot reopen it after an answer",() => {
  const crew = new Crew(run)
  const msg = {seq:1,from:"w1",to:"lead",kind:"question",text:"Miles?"}
  crew.message(msg)
  crew.message({...msg,seq:2,kind:"note",text:"Working"})
  for (const referred of [true,false,true]) {
    assert.deepEqual(crew.message({...msg,referred}),[])
    assert.equal(crew.view().questions[0].question.referred,referred)
    assert.equal(crew.traffic.length,2)
  }
  crew.message({seq:3,re:1,from:"lead",to:"w1",kind:"answer",text:"Yes"})
  crew.message({...msg,referred:true})
  assert.deepEqual(crew.view().questions,[])
})

test("Engine stream joins pickup, repeated referral and relay with no extra exchanges",() => {
  // The task and referral fixtures from the engine's queue integration tests,
  // with the timestamps, brief and event key normalized for this run.
  const rows = readFileSync(new URL("tree-stream.jsonl",import.meta.url),"utf8").trim().split("\n").map(JSON.parse)
  const crew = new Crew("r")
  const states = new Set(), referrals = []
  for (const row of rows) {
    if (row.msg) {
      crew.message(row.msg)
      referrals.push(crew.view().questions.some(({question}) => question.referred))
    } else crew.row(row)
    const data = outline(view(crew))
    assert.deepEqual(list(data.all),["t1"])
    states.add(data.all[0].state)
  }
  assert.deepEqual([...states],["queued","working","waiting"])
  assert.deepEqual(referrals,[false,true,false,false])
  assert.deepEqual(crew.traffic.map(m => m.kind),["brief","question","answer"])
  assert.equal(outline(view(crew)).slots,1)
})

test("Only referred peer questions enter chat and removing the flag withdraws the chip",() => {
  const crew = new Crew(run)
  for (const row of [task(1),task(2),agent(1),agent(2)]) crew.row(row)
  const msg = {seq:1,from:"w2",to:"w1",kind:"question",text:"Use meters?"}
  crew.message(msg)
  assert.deepEqual(crew.view().questions,[])
  crew.message({...msg,referred:true})
  assert.equal(crew.view().questions[0].question.text,msg.text)
  crew.message(msg)
  assert.deepEqual(crew.view().questions,[])
  assert.equal(outline(view(crew)).nodes.get("t2").status,"Waiting · Asked w1")
})
