// A scripted daemon for the page. It speaks the same requests and events as the real one, outlives
// the window that shows it, and needs no process. The tests and the preview both run on it.
const folder = "/work/you/atlas"
const runs = Array.from("abcdef", c => "r"+c.repeat(32))
const say = (id,text) => ({type:"item",item:{id,role:"assistant",text}})
const tool = (id,text,more) => ({type:"item",item:{id,role:"activity",kind:"commandExecution",text,status:"completed",durationMs:840,...more}})
export const fault = (code,message,more) => ({code,message,...more})

const plan = "The issue asks for EU data residency per workspace and a migration without downtime.\n\nI split it like this:\n\n- **Explore:** audit every customer data store and trace request to database routing.\n- **Interface:** one region resolver. Everything else depends on it.\n- **Implement:** migration, storage, search, jobs and settings in parallel."
const story = [
  {type:"turn",id:"t1",text:"Take issue #2318 and get it ready to merge."},tool("c1","gh issue view 2318"),tool("c2","git log --oneline -20"),
  say("a1",plan),{type:"usage",input:18400,output:1260},{type:"done",status:"completed",ms:252000},
  {type:"turn",id:"t2",from:"agents",text:"",cause:[{from:"w2",kind:"done",status:"idle"}]},
  say("a2","Both audits are done. Customer data lives in 11 stores. Two are missing from the issue: the webhook retry queue and the nightly export bucket. I added both to t7."),
  {type:"usage",input:9100,output:240},{type:"done",status:"completed",ms:38000}
]
const reply = "The region resolver is merged, so t4 to t8 are unblocked. Each runs in its own worktree. The migration is the hardest task, so it runs on the strongest model.\n\nOne decision is yours. The cutover has to block tenant writes for a moment. w4 asks whether up to 1 s is fine."
// What each client reports about its MCP servers once its process runs.
const servers = {
  claude:[{name:"linear",status:"connected",tools:["create_issue","list_issues"]},{name:"sentry",status:"auth",tools:[]}],
  codex:[{name:"linear",status:"configured",tools:["create_issue"]}]
}
const agents = {
  w1:["Audit customer data stores","explorer","claude-sonnet-5-6","11 stores. The webhook retry queue and the nightly export bucket are not in the issue."],
  w2:["Trace request to database routing","explorer","gpt-6-luna","Every request resolves its workspace first, in one function."],
  w3:["Region resolver interface","implementer","claude-opus-5-6","Merged. Lookups are cached for 60 s."],
  w4:["Live tenant migration","implementer-hard","claude-opus-5-6"],
  w5:["Regional object storage and presigned URLs","implementer","claude-sonnet-5-6"],
  w6:["Background jobs, webhooks, exports","implementer","gpt-6-luna"]
}
const working = ["w4","w5","w6"]

export class Daemon {
  constructor(scene = "first") {
    Object.assign(this,{run:runs[0],empty:true,rows:[],seq:0,draft:"",driver:"claude",model:"claude-opus-5-6",effort:"high",workspace:folder,
      items:[],hold:null,join:null,switching:null,closed:{},open:new Map(),handoffs:new Map(),editing:new Set(),drafted:0,tasks:new Map(),mail:[],steps:{},waits:{},paused:null,live:null,running:null,grants:[],trouble:null,time:Date.now()-7200000,earlier:[],
      calls:[],seen:new Set(),refuse:{},down:false,busy:false,replies:null,timers:new Set(),emit:null})
    this[scene]()
    if (!this.empty) this.process()
  }
  // The time, which the preview runs faster.
  now() { return Date.now() }
  later(ms,act) {
    const id = setTimeout(() => { this.timers.delete(id); act() },ms)
    this.timers.add(id)
  }
  end() {
    for (const id of this.timers) clearTimeout(id)
    this.timers.clear()
    this.emit = null
  }

  // ---- situations
  first() {}
  // Each turn begins a little after the one before it.
  past(rows = story) {
    for (const row of rows) {
      if (row.type === "turn") this.time += 5000
      this.store({...row.type === "turn" && {at_ms:this.time},...row})
      if (row.type === "done") this.time += row.ms
    }
  }
  crew(state,more) {
    Object.entries(agents).forEach(([id,[title,role,model,result]],i) => {
      const busy = working.includes(id)
      this.tasks.set("t"+(i+1),{task_id:"t"+(i+1),title,position:i,created_ms:this.rows[0]?.at_ms+60000,finished_ms:busy && state === "in_progress" ? null : this.time-1000,role,kind:"implement",created_by:"lead",claimed_by:id,model,effort:"high",
        workspace:"own",full_access:true,state:busy ? state : "done",result:busy && state !== "done" ? null : result || "Merged.",...busy && more})
      if (busy && state === "in_progress") this.steps[id] = [2,6,"Replay the change log"]
    })
    if (state !== "done") this.tasks.set("t8",{task_id:"t8",title:"Settings UI and audit log",position:8,created_ms:this.rows[0]?.at_ms+60000,state:"queued",role:"implementer",
      kind:"implement",created_by:"lead",model:"claude-sonnet-5-6",effort:"medium",workspace:"own",after:["t4"]})
  }
  ask() {
    this.mail.push({seq:++this.seq,from:"w4",to:"lead",kind:"question",referred:true,ts_ms:this.now()-20000,
      text:"Can I block writes for up to 1 s during cutover?"})
  }
  working() {
    this.past(); this.crew("in_progress"); this.ask()
    this.draft = "Also check that webhooks keep their order"
    this.begin({id:"t3",from:"agents",text:"",cause:[{from:"w4",kind:"question",status:null}],at_ms:this.now()-41000})
    this.store(say("a3",reply.slice(0,reply.indexOf("The migration"))))
  }
  rebooted() {
    this.past()
    this.past([{type:"turn",id:"t3",text:"Start t4 to t8."},say("a3",reply.slice(0,reply.indexOf(" The migration"))),
      {type:"done",status:"interrupted",ms:68000,message:"The daemon stopped during this turn."},
      {type:"note",text:"The daemon restarted. It interrupted 3 agents: w4, w5, w6."}])
    this.crew("cancelled",{reason:"Interrupted by a restart"})
    this.paused = "Waiting for your next message"
  }
  unreadable() { this.store({type:"note",text:"heldout.db was damaged, so the daemon created a new one. The earlier conversation, tasks, memories and Event log are in /work/you/Library/Application Support/heldout/heldout.db.broken-1. Heldout deletes that file after 30 days."}) }
  foreign() { this.trouble = {message:"The daemon could not read the session stored in heldout.db. It stays there, and a newer version of Heldout may be able to read it. /restart opens an empty session. The old one then stays in heldout.db for 30 more days.",offer:["restart"]} }
  outside() { this.signedOut = true }
  finished() {
    this.past()
    this.past([{type:"turn",id:"t3",text:"Yes, up to 1 s is fine."},
      say("a3","Everything is merged. The E2E run migrated a tenant under write load: 0 of 48,210 writes lost, writes blocked for 340 ms. Production cutovers stay behind a flag, off by default."),
      {type:"usage",input:41200,output:3900},{type:"done",status:"completed",ms:1140000}])
    this.crew("done")
  }
  refused() {
    this.past(); this.crew("in_progress"); this.ask()
    this.past([{type:"turn",id:"t3",text:"",from:"agents",cause:[{from:"w4",kind:"question",status:null}]},say("a3",reply),{type:"done",status:"completed",ms:52000}])
  }
  stuck() {
    this.past(); this.crew("in_progress")
    this.begin({id:"t3",text:"How far is the migration?",at_ms:this.now()-96000})
    this.store(tool("c9","git -C ../w4 log --oneline"))
    this.held = {type:"quiet",seconds:64}
  }
  stopped() {
    this.past(); this.crew("in_progress")
    this.past([{type:"turn",id:"t3",text:"How far is the migration?"},
      {type:"done",status:"failed",ms:12000,accepted:true,message:"Claude Code exited without returning a result. Exit code 137. The next message starts a new process."}])
  }
  lost() {
    this.stopped()
    this.trouble = {message:"Claude Code exits right after it starts. Check the login with claude auth status.",offer:["replace","restart"]}
  }
  cleaned() {
    this.finished()
    this.tasks.get("t5").folder = "Uncommitted changes."
  }
  kept() {
    this.cleaned()
    this.leftover = "Removed 5 worktrees, kept the branches. Kept 1 worktree. w5: Uncommitted changes."
  }
  compacting() {
    this.finished()
    this.begin({id:"t4",text:"Now write the runbook for a production cutover."})
    this.held = {type:"progress",phase:"compacting"}
  }
  tidying() {
    this.finished()
    this.held = {type:"compaction",state:"started"}
  }
  queued() {
    this.working()
    this.items = [["f1","Then update the changelog."],["f2","And add the new flag to the settings page."]].map(([id,text]) => ({id,at_ms:this.now(),text,images:0,status:"queued"}))
    this.hold = "busy"
  }
  // Commands that the user typed after a `!`. The last one waits for a sign-in in the browser.
  commanded() {
    this.past()
    for (const [id,command,output,end] of [
      ["k1","git status --short"," M src/region/resolver.ts\n?? notes.md\n",{code:0}],
      ["k2","npm test -- region","✖ keeps the order of webhooks (12 ms)\n  Expected 3 retries, saw 2.\n\n1 failing\n",{code:1}],
      ["k3","npm run dev","Listening on port 5173\n",{status:"stopped"}],
      ["k4","seq 100000",Array.from({length:4000},(_,i) => 96001+i).join("\n")+"\n",{code:0,cut:564894,file:"/work/you/.local/state/heldout/commands/raaaa/18.log"}],
      ["k5","docker compose logs -f","web-1  | ready\n",{status:"interrupted"}],
      ["k6","npm login","Create your account or sign in at:\nhttps://www.example.org/login?next=/cli/8f3a.\nPress ENTER to open in the browser...",null]
    ]) {
      this.command({id,text:"!"+command})
      this.print(id,output)
      if (end) this.over(id,end)
    }
  }
  // Many turns, as after weeks of use.
  long(count = 2000) {
    const text = "Checked `src/region/resolver.ts` and its callers.\n\n- The cache holds 60 s\n- Reads go to the replica\n\n```ts\nexport const region = (id: string) => cache.get(id) ?? resolve(id)\n```\n\n| Store | Rows |\n|---|---|\n| orders | 48,210 |"
    for (let n = 0; this.rows.length < count; n++) this.past([{type:"turn",id:"m"+n,text:"Question "+n},
      tool("x"+n,"rg region src"),tool("y"+n,"cargo test region"),tool("z"+n,"git diff --stat"),say("s"+n,"Answer "+n+". "+text),
      {type:"usage",input:900,output:80},{type:"done",status:"completed",ms:9000}])
  }

  // ---- the Orchestrator
  send(event) { if (!this.down) this.emit?.("session-event",structuredClone(event)) }
  store(row) {
    const full = {seq:++this.seq,...row.type === "turn" && {at_ms:this.now(),images:0,model:this.model,effort:this.effort,from:"user"},...row}
    if (["turn","command"].includes(row.type)) this.empty = false
    const old = row.type === "item" && this.rows.findLastIndex(r => r.type === "item" && r.item.id === row.item.id)
    if (old >= 0 && old !== false && this.live) this.rows[old] = full
    else this.rows.push(full)
    this.send(full)
    return full
  }
  // The client process starts with the first turn and says which servers it has.
  process() {
    if (this.running === this.driver || !servers[this.driver]) return
    this.running = this.driver
    this.tools()
  }
  tools() {
    this.send({type:"tools",servers:{harness:this.running,state:"ok",complete:true,workspace:this.workspace,servers:servers[this.running]}})
  }
  begin(row) {
    this.live = this.store({type:"turn",...row})
    this.held = null
    this.process()
  }
  delta(id,text) {
    const row = this.rows.findLast(r => r.type === "item" && r.item.id === id)
    if (row) row.item.text += text
    else this.rows.push({seq:++this.seq,...say(id,text)})
    this.send({type:"delta",id,text})
  }
  finish(status = "completed",more) {
    if (!this.live) return
    const ms = this.now()-this.live.at_ms
    this.live = this.held = null
    for (const request of this.open.keys()) this.resolve(request)
    this.store({type:"done",status,ms,accepted:true,...more})
    if (status !== "completed" && this.items.length && !this.switching) this.waiting(status === "failed" ? "failed" : "stopped")
    else this.next()
  }
  // Streams a reply word by word, like a model.
  write(text,then,id = "reply-"+this.live.id) {
    const turn = this.live, words = text.match(/\S+\s*/g)
    const word = () => {
      if (this.live !== turn) return
      if (!words.length) { this.store({type:"usage",input:12600,output:410}); this.finish(); return then?.() }
      this.delta(id,words.shift())
      this.later(60,word)
    }
    word()
  }
  command({id,text}) {
    if (this.seen.has(id)) return
    this.seen.add(id)
    this.store({type:"command",id,at_ms:this.now(),command:text.slice(1).trim(),status:"running",output:""})
    this.commands()
  }
  ran() { return this.rows.filter(row => row.type === "command" && row.status === "running") }
  commands() { this.send({type:"commands",running:this.ran().length}) }
  print(id,text) {
    this.rows.find(row => row.id === id).output += text
    this.send({type:"output",id,text,cut:0,file:null})
  }
  over(id,{status = "ended",...end}) {
    const row = Object.assign(this.rows.find(row => row.id === id),{status,...end})
    this.commands()
    this.send(row)
  }
  waiting(hold = this.hold) {
    this.hold = !this.items.length ? null : hold === "busy" && this.editing.has(this.items[0].id) ? "editing" : hold
    if (this.join && !this.joined().length) this.join = null
    if (this.hold === "busy" && this.joins(this.items[0].id)) this.hold = "joining"
    if (this.hold === "busy" && this.switching) this.hold = "switching"
    this.send({type:"waiting",items:this.items.map(({parts,...item}) => ({...item,joined:parts?.length ?? 0})),hold:this.hold,join:this.join})
  }
  // ---- joining. `writes` is the cheap model: it gets the texts and answers through `wrote`.
  joined() { return this.items.filter(({id}) => this.join?.ids.includes(id)) }
  joins(id) { return !!this.join && this.join.state !== "failed" && this.join.ids.includes(id) }
  writes(texts) { this.wrote({model:"claude-haiku-5-5",text:texts.join(" ")}) }
  wrote(end) {
    if (!this.join) return
    Object.assign(this.join,{state:end.reason ? "failed" : "ready"},end)
    this.waiting("busy")
    this.next()
  }
  // ---- another model takes over. `briefs` is the one before it, `starts` is the new one. They answer through `briefed` and `started`.
  briefs() { this.briefed({text:"The migration is merged. The runbook is next."}) }
  briefed({text,why = null}) {
    if (this.switching?.state !== "writes") return
    this.briefing = {text,why}
    this.change("starts")
    this.starts()
  }
  starts() { this.started() }
  started({reason} = {}) {
    const {from,to,effort} = this.switching, name = id => id.replace(/^claude-(\w+)-(\d)-(\d)$/,"$1 $2.$3").replace(/^gpt-([\d.]+)-(\w+)$/,"$2 $1").replace(/^gemini-\d+-/,"").replace(/^./,first => first.toUpperCase())
    if (!reason) this.store({type:"switch",id:"switch-"+this.seq,from,to,...this.briefing})
    this.switching = null
    if (reason) this.store({type:"note",text:`${name(to)} could not take over: ${reason} ${name(from)} still leads this chat.`})
    this.send({type:"switching",state:null})
    if (reason) return this.waiting("failed")
    this.routed({model:to,effort})
    this.begin({id:"turn-"+this.seq,from:"switch",text:""})
    this.leads()
  }
  leads() { this.write("I have the briefing and go on from there.") }
  change(state) {
    this.switching = {...this.switching,state}
    this.send({type:"switching",state,from:this.switching.from,to:this.switching.to})
  }
  advance() {
    if (this.live || this.switching.state !== "waits") return
    this.change("writes")
    this.briefs()
  }
  routed(choice) {
    Object.assign(this,choice)
    if (choice.model) this.driver = /^agy:|^gemini/.test(choice.model) ? "agy" : choice.model.startsWith("gpt") ? "codex" : "claude"
    this.send({type:"route",model:this.model,effort:this.effort,driver:this.driver,workspace:this.workspace})
  }
  next() {
    if (this.switching) return this.advance()
    if (!this.items.length || this.live || this.hold === "stopped" || this.editing.has(this.items[0].id) || this.joins(this.items[0].id) || this.hold === "failed") return
    const [{id,text,images,corrects,parts}] = this.items.splice(0,1)
    this.waiting("busy")
    this.received({id,text,images,...corrects && {corrects},...parts && {joined:parts.length}})
  }
  received({id,text,images = 0,...about}) {
    this.begin({id,text,images,...about})
    this.replies?.(text)
  }
  request(event) { this.open.set(event.request,event); this.send(event) }
  // A window that opens later gets the whole call with its latest state, or the result.
  handoff(event) {
    const done = event.state === "done"
    const full = {type:"handoff",...event,...done && {id:"handoff-"+event.request}}
    this.handoffs.set(event.request,done ? full : {...this.handoffs.get(event.request),...full})
    this.send(full)
  }
  resolve(request) { this.open.delete(request); this.send({type:"resolved",request}) }

  // ---- what the window sees
  connect(emit) { this.emit = emit }
  show() {
    this.editing.clear()
    this.drafted = 0
    const from = this.start(this.rows.length)
    this.send({type:"session",run:this.run,workspace:this.workspace,workspace_id:"ws-1",driver:this.driver,model:this.model,effort:this.effort,
      empty:this.empty,draft:this.draft,rows:this.rows.slice(from),more:from > 0})
    if (this.items.length) this.waiting()
    for (const event of [...this.open.values(),...this.handoffs.values()]) this.send(event)
    if (this.grants.length) this.send({type:"grants",items:this.grants})
    if (this.switching) this.change(this.switching.state)
    if (this.running) this.tools()
    if (this.ran().length) this.commands()
    if (this.held) this.send(this.held)
    if (this.trouble) this.send({type:"trouble",...this.trouble})
  }
  // About 200 rows, from the start of a turn.
  start(end) {
    let from = Math.max(0,end-200)
    while (from > 0 && this.rows[from].type !== "turn") from--
    return from
  }
  row(kind,data) { this.emit?.("live-row",{[kind]:{run_id:this.run,...data}}) }
  follow(run) {
    if (run !== this.run) return
    // The window can close before its answer comes.
    if (!this.emit) return
    this.emit("live-connection",{run,status:"connecting"})
    this.row("queue",{paused:this.paused,running:[...this.tasks.values()].filter(t => t.state === "in_progress").length,starts_left:40})
    for (const task of this.tasks.values()) {
      this.row("task",task)
      const id = task.claimed_by, step = this.steps[id], done = task.state !== "in_progress"
      if (!id) continue
      this.row("agent",{agent_id:id,task_id:task.task_id,parent_id:"lead",role:task.role,model:task.model,effort:task.effort,title:task.title,access:"full",workspace:"own"})
      this.row("event",{agent_id:id,kind:"agent_start",seq:++this.seq,ts_ms:this.now()-600000})
      if (step && !done) this.row("milestone",{agent_id:id,done:step[0],total:step[1],label:step[2]})
      if (this.waits[id] && !done) this.row("worker_state",{agent_id:id,state:"waiting",reason:this.waits[id],ts_ms:this.now()})
      if (done) this.row("event",{agent_id:id,kind:"agent_end",ok:true,seq:++this.seq,ts_ms:this.now()-60000})
    }
    for (const msg of this.mail) this.emit("live-msg",{run,replay:true,msg:Object.assign(msg,{seq:++this.seq})})
    this.emit("live-connection",{run,status:"live"})
  }
  // The daemon goes away and comes back. The page has to be right again afterwards.
  drop() { this.emit?.("session-event",{type:"offline"}); this.down = true }
  back() { this.down = false; this.show() }

  handle({op,...body}) {
    const item = () => {
      const found = this.items.find(item => item.id === body.id)
      if (!found || ["sending","steering"].includes(found.status)) throw fault("gone","The Orchestrator already has this message.")
      if (this.joins(found.id)) throw fault("busy","This follow-up is being joined.")
      return found
    }
    switch (op) {
      case "send":
        for (const [request,event] of this.handoffs) if (event.id === body.id) this.handoffs.delete(request)
        if (this.seen.has(body.id)) return {}
        if (body.corrects) {
          const earlier = this.items.find(({id}) => id === body.corrects) ?? this.rows.find(({id}) => id === body.corrects)
          if (!earlier) throw fault("gone","This chat does not hold the message to correct.")
          body.corrects = earlier.text
        }
        this.seen.add(body.id)
        const message = {id:body.id,at_ms:this.now(),text:body.text,images:body.images?.length ?? 0,status:"queued",...body.corrects && {corrects:body.corrects}}
        if (this.live && body.now) {
          this.items.unshift(message)
          this.finish("interrupted")
          this.hold = null; this.next()
        } else if (this.live || this.switching || this.items.length && this.hold !== "stopped") {
          this.items.push(message)
          this.waiting("busy")
        } else this.received({id:body.id,text:body.text,images:body.images?.length,...body.corrects && {corrects:body.corrects}})
        return {}
      case "command": this.command(body); return {}
      case "stop_command": {
        const rows = this.ran().filter(row => !body.id || row.id === body.id)
        if (!rows.length) throw fault("gone","The command has ended.")
        for (const {id} of rows) this.over(id,{status:"stopped"})
        return {}
      }
      case "edit": {
        const found = item()
        if (body.text) found.text = body.text
        this.editing[body.text || body.cancel ? "delete" : "add"](found.id)
        this.waiting("busy")
        this.next()
        return {}
      }
      case "remove": item(); this.items = this.items.filter(({id}) => id !== body.id); this.waiting(); return {}
      case "join": {
        if (body.cancel) this.join = null
        else if (body.ids) {
          this.join = {ids:body.ids,state:"writing"}
          for (const id of body.ids) this.editing.delete(id)
          this.waiting("busy")
          this.writes(this.joined().map(({text}) => text))
          return {}
        } else {
          if (this.join?.state !== "ready") throw fault("gone","This join has ended.")
          const parts = this.joined(), at = this.items.indexOf(parts[0])
          this.items = this.items.filter(item => !parts.includes(item))
          this.items.splice(at,0,{...parts[0],id:body.id,text:body.text,images:parts.reduce((sum,{images}) => sum+images,0),parts})
          this.join = null
        }
        this.waiting("busy")
        this.next()
        return {}
      }
      case "split": {
        const found = item()
        this.items.splice(this.items.indexOf(found),1,...found.parts)
        this.waiting()
        return {}
      }
      case "again": item().status = "queued"; this.hold = "busy"; this.next(); return {}
      case "resume": this.hold = "busy"; this.next(); return {}
      case "stop":
        if (!this.live) throw fault("gone","The turn has ended.")
        if (this.held?.phase === "compacting" && !this.stopping) { this.stopping = true; this.send({type:"stopping",after:"compaction"}) }
        else { this.stopping = false; this.later(0,() => this.finish("interrupted",{accepted:this.held?.phase !== "compacting"})) }
        return {}
      case "answer": if (!this.open.has(body.request)) throw fault("gone","The approval has ended."); this.resolve(body.request); return {}
      case "handoff": {
        const {request,action,client = null} = body, {server,operation} = this.handoffs.get(request) ?? {}
        if (action === "dismiss") this.handoffs.delete(request)
        else if (action === "approve") this.handoff({request,state:"checking",client})
        else this.handoff({request,state:"done",client,server,operation,status:"not_run",reason:action === "stop" ? "stopped" : "declined"})
        return {}
      }
      case "draft": if (body.number > this.drafted) Object.assign(this,{draft:body.text,drafted:body.number}); return {}
      case "route": {
        if (this.live || this.switching) throw fault("busy","The effort and the project can change only between turns.")
        if (!this.empty && (body.workspace || body.model && body.model !== this.model)) throw fault("pinned","This session has begun. Run /restart to change its project.")
        this.routed(body)
        return {}
      }
      case "models": return {closed:this.closed}
      case "switch": {
        const {model,effort = "high",now,cancel} = body, {state} = this.switching ?? {}
        if (cancel) {
          this.switching = null
          this.send({type:"switching",state:null})
          this.waiting("busy")
          this.next()
        } else if (now) {
          if (!state) throw fault("gone","The change of the model has ended.")
          if (state === "waits") this.finish("interrupted")
          else if (state === "writes") this.briefed({text:"## What the user wrote, oldest first\n\n> "+this.rows.find(row => row.from === "user").text,why:"You skipped the briefing."})
        } else {
          if (state) throw fault("busy","Another model is taking over. Cancel that first.")
          if (this.closed[model]) throw fault("invalid",`This model cannot start now: ${this.closed[model]}.`)
          this.switching = {from:this.model,to:model,effort}
          this.change("waits")
          this.waiting("busy")
          this.advance()
        }
        return {}
      }
      case "chats": {
        const first = this.rows.find(row => row.type === "turn" && row.from === "user" || row.type === "command")
        const open = first && {run:this.run,title:first.text || "!"+first.command,workspace:this.workspace,at_ms:this.now(),closed_ms:null}
        return {chats:[...open ? [open] : [],...this.earlier.map(({run,title,workspace,at_ms,closed_ms}) => ({run,title,workspace,at_ms,closed_ms}))]}
      }
      case "page": {
        if (body.run && body.run !== this.run) return {rows:this.earlier.find(({run}) => run === body.run)?.rows ?? [],more:false}
        const end = this.rows.findIndex(row => row.seq === body.before), from = this.start(end)
        return {rows:this.rows.slice(from,end),more:from > 0}
      }
      case "replace":
        this.trouble = null; this.send({type:"trouble",message:null})
        this.finish("interrupted")
        this.running = null
        this.store({type:"note",text:"Claude Code was stopped. The next message resumes its session in a new process. Agents keep running."})
        return {}
      case "restart": return this.restart(body)
      default: return {}
    }
  }
  restart({cancel} = {}) {
    if (this.live) throw fault("busy","A turn is running. Stop it first.")
    if (cancel) for (const task of this.tasks.values()) if (["in_progress","queued"].includes(task.state)) task.state = "cancelled"
    if (this.items.length) throw fault("busy",this.items.length > 1 ? this.items.length+" messages wait. Send or remove them first." : "1 message waits. Send or remove it first.")
    const states = {in_progress:"working",queued:"queued"}, asks = new Set(this.mail.filter(m => m.kind === "question").map(m => m.from))
    const held = [...this.tasks.values()].filter(t => states[t.state])
      .map(t => ({id:t.claimed_by || t.task_id,title:t.title,state:asks.has(t.claimed_by) ? "waiting" : states[t.state]}))
    if (held.length) throw fault("agents","Finish or cancel these first.",{agents:held})
    const [chat] = this.handle({op:"chats"}).chats
    if (chat?.closed_ms === null) this.earlier.unshift({...chat,closed_ms:this.now(),rows:this.rows})
    Object.assign(this,{run:runs[(runs.indexOf(this.run)+1)%runs.length],empty:true,rows:[],mail:[],items:[],join:null,handoffs:new Map(),grants:[],trouble:null,held:null,running:null})
    this.tasks.clear()
    this.show()
    // The new session does not wait for the worktrees.
    if (this.leftover) this.later(100,() => { this.store({type:"note",text:this.leftover}); this.leftover = null })
    return {}
  }
  async invoke(name,args) {
    if (name === "session") {
      this.calls.push(args.body)
      if (this.down) throw fault("offline","The daemon did not answer.")
      if (this.refuse[args.body.op]) throw this.refuse[args.body.op]
      return this.handle(structuredClone(args.body))
    }
    if (name === "session_open") {
      if (this.refuse.open) throw this.refuse.open
      return void (this.busy ? this.emit("session-event",{type:"engine_wait"}) : this.show())
    }
    // `arrive` is what comes back from the browser.
    if (name === "sign_in") return new Promise((resolve,reject) => {
      this.arrive = message => message ? reject({message}) : (this.signedOut = false,resolve(null))
    })
    if (name === "sign_in_cancel") return void this.arrive("The sign-in was cancelled.")
    if (name === "account") return this.signedOut ? null : {email:"mira@example.com"}
    if (name === "sign_out") return void (this.signedOut = true)
    if (name === "follow") return void setTimeout(() => this.follow(args.run))
    if (name === "code_files") return this.groups ?? []
    if (name === "local_data") return {}
    if (name === "client_status") return {signIn:{state:"signed-in",who:null,plan:null},limits:[]}
    if (name === "agent_failures") return {days:30,agents:{},briefs:{}}
    if (name === "recent_failures") return []
    if (name === "awake") return {mode:"closed",lid:true,state:"Awake: 2 agents working."}
    if (name === "results") return {on:args.on ?? true}
    return null
  }
}
