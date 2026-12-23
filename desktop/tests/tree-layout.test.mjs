import {readFileSync} from "node:fs"
import assert from "node:assert/strict"
import {test} from "node:test"
import {chrome,desktop} from "./sidebar-page.mjs"

const options = {skip:chrome ? false : "Set CHROME_BIN to run Chromium",timeout:30000}

function geometry() {
  const issues = []
  const scroll = $("tree-scroll"), tree = $("tree")
  const rows = Array.from(tree.querySelectorAll(".node"))
  const box = scroll.getBoundingClientRect()
  if ($("offscreen").hidden && box.bottom !== $("sidebar").getBoundingClientRect().bottom)
    issues.push("tree does not fill sidebar")
  scroll.scrollTop = 0
  let last = 0
  for (const row of rows) {
    if (row.offsetTop < last) issues.push("overlap "+row.dataset.key)
    last = row.offsetTop + row.offsetHeight
  }
  for (const row of rows) {
    row.scrollIntoView({block:"center"})
    const rect = row.getBoundingClientRect()
    const hit = document.elementFromPoint(rect.left+rect.width/2,rect.top+rect.height/2)
    const top = row === rows[0] ? box.top : box.top+rows[0].offsetHeight
    if (rect.top < top-1 || rect.bottom > box.bottom+1 || !row.contains(hit)) {
      issues.push([row.dataset.key,rect.top,rect.bottom,top,box.bottom,hit?.className])
    }
    for (const part of row.querySelectorAll("code,.state,.model,.role,.extra,.toggle")) {
      const r = part.getBoundingClientRect()
      if (r.left < rect.left || r.right > rect.right || r.bottom > rect.bottom || r.top < rect.top)
        issues.push("clipped "+part.className+" "+row.dataset.key)
    }
  }
  scroll.scrollTop = 0
  for (const node of document.querySelectorAll("body,main,nav,form,aside,section,div,button,.copy,.row1,.row2,.row3,.person,.route-line")) {
    if (node.clientWidth && node.scrollWidth > node.clientWidth)
      issues.push([node.id || node.className || node.tagName,node.scrollWidth,node.clientWidth])
  }
  for (const node of [$("composer"),$("question")]) {
    const r = node.getBoundingClientRect()
    if (r.left < 0 || r.right > innerWidth || r.top < 0 || r.bottom > innerHeight) issues.push("outside "+node.id)
  }
  return issues
}

function populate(count) {
  connection("connecting")
  const sub = count === 35
  const workers = Array.from({length:count-(sub ? 1 : 0)},(_,n) => n+1)
  for (const n of workers) {
    const model = ["gpt-6.3-astra","agy:claude-opus-5-5","gemini-4-neon","claude-sonnet-5-6"][n%4]
    agent(n,{model,role:n === count-1 ? "writer" : "implementer",effort:"high",access:"full"})
  }
  for (const n of workers.reverse()) {
    const parent = n%4 === 1 ? null : n-1
    const parent_task_id = parent ? "t"+parent : null
    task(n,{state:"in_progress",parent_task_id,created_by:parent ? "w"+parent : "lead",
      claimed_by:"w"+n,title:n === 4 ? "Unbroken".repeat(80) : "Draw profile axes "+n})
    row("milestone",{agent_id:"w"+n,done:2,total:5,label:"Check spacing"})
  }
  if (sub) {
    row("agent",{agent_id:"afdd8e1eb53",parent_id:"w4",role:"explore",title:"Review height data"})
    row("event",{agent_id:"afdd8e1eb53",kind:"agent_start"})
  }
  connection("live")
}

// Holds the timers of the page. `pass` lets their time go by at once.
function hold() {
  const due = new Map(), clear = clearTimeout
  let now = 0, last = 0
  window.setTimeout = (act,ms = 0) => {
    due.set("held"+(++last),{at:now+ms,act})
    return "held"+last
  }
  window.clearTimeout = id => due.delete(id) || clear(id)
  window.pass = ms => {
    const end = now+ms
    for (;;) {
      const [next] = Array.from(due).filter(([,{at}]) => at <= end).sort(([,a],[,b]) => a.at-b.at)
      if (!next) break
      due.delete(next[0])
      now = next[1].at
      next[1].act()
    }
    now = end
    return frame()
  }
}

for (const [width,height] of [[580,480],[1024,700],[1440,900]]) {
  test("Tree geometry and chat at "+width+"x"+height,options,async t => {
    const {evaluate,shot} = await desktop(t,width,height)
    const run = script => evaluate("(async()=>{"+script+"\n})()")
    const measure = async label => {
      const errors = await evaluate("("+geometry.toString()+")()")
      assert.deepEqual(errors,[],label+" "+JSON.stringify(errors.slice(0,4)))
      assert.deepEqual(await evaluate("errors"),[])
    }
    assert.equal(await evaluate('$("model").value'),"claude-opus-5-6")
    assert.equal(await evaluate('$("sidebar").offsetWidth'),width === 580 ? 52 : width === 1024 ? 280 : 328)
    if (width === 580) await evaluate('$("sidebar-toggle").click()')
    await measure("no tasks")
    await evaluate("begin()")
    for (const count of [0,1,7,35]) {
      await run("void ("+populate.toString()+")("+count+")\nawait frame()")
      assert.equal(await evaluate('Number($("agent-count").textContent)'),count)
      if (count === 35) {
        assert.equal(await evaluate('document.querySelector("[data-key=afdd8e1eb53]").getAttribute("aria-level")'),"6")
        await run('mail({from:"w34",to:"lead",kind:"question",text:"Use kilometers?",referred:true})\n'+
          'chat("item",{item:{id:"ask",role:"assistant",text:"Writer w34 asks, use kilometers?"}})\nawait frame()')
        assert.equal(await evaluate('$("question").hidden'),false)
        assert.equal(await evaluate('$("offscreen").hidden'),false)
        await evaluate('$("offscreen").click()')
        assert.equal(await evaluate("document.activeElement.dataset.key"),"t34")
        await evaluate('$("tree-scroll").scrollTop=0')
      }
      await measure(count+" agents")
      if (count === 35) await shot("crowded-"+width+"x"+height)
    }
    await run('for (const i of Array.from({length:20},(_,i) => i+36)) task(i)\nawait frame()')
    await measure("queued")
    await evaluate('document.querySelector("[data-type=more]").click()')
    await measure("all queued")
    await run('const css=document.createElement("style")\n'+
      'css.textContent="* {scrollbar-width:auto!important} * {scrollbar-color:auto!important} #tree-scroll, #transcript {scrollbar-gutter:stable} ::-webkit-scrollbar {width:15px!important}"\n'+
      'document.head.append(css)\nawait frame()')
    assert.equal(await evaluate('$("tree-scroll").offsetWidth-$("tree-scroll").clientWidth'),15)
    await measure("forced 15px scrollbar")
    await evaluate('$("fold").click()')
    await measure("folded")
    assert.ok(await evaluate('document.querySelector(".node .badge") !== null'))
    assert.equal(await evaluate("document.getAnimations().length"),0)
    await evaluate('$("sidebar-toggle").click()')
    assert.equal(await evaluate('$("sidebar").offsetWidth'),52)
    assert.equal(await evaluate('$("sidebar-toggle").getAttribute("aria-expanded")'),"false")
    await evaluate('$("rail-reply").click()')
    assert.equal(await evaluate('document.activeElement.id'),"message")
    assert.equal(await evaluate('$("question").hasAttribute("data-context")'),true)
    await evaluate('keypress($("message"),"Escape")')
    assert.equal(await evaluate('$("question").hasAttribute("data-context")'),false)
    assert.equal(await evaluate('daemon.calls.some(({op})=>op==="stop")'),false)
  })
}

test("Pickup holds position and settlement waits for focus, a card and the pointer",options,async t => {
  const {evaluate,send} = await desktop(t,1024,700,false)
  await evaluate("begin()")
  await evaluate('task(1),task(2),task(3),frame()')
  // The only check of the height of a row and of the space between two.
  assert.deepEqual(await evaluate('Array.from(document.querySelectorAll("#tree .node"),row => [row.offsetTop,row.offsetHeight])'),
    [[4,56],[60,70],[130,70],[200,70]])
  await evaluate('window.original=document.querySelector("[data-key=t2]"),window.topY=original.offsetTop')
  await evaluate("("+hold+")()")
  await evaluate('task(2,{claimed_by:"w2",state:"in_progress"}),agent(2),frame()')
  assert.equal(await evaluate('document.querySelector("[data-key=t2]") === original && original.offsetTop === topY'),true)
  assert.equal(await evaluate('document.querySelectorAll(".moving .stalk").length'),1)
  await evaluate('original.focus(),keypress(original,"Enter")')
  assert.equal(await evaluate('$("card").hidden'),false)
  // The messages at the row leave too, so from here only the card holds it. Without a hold a
  // finished row leaves within half a second.
  await evaluate('task(2,{state:"done",claimed_by:"w2",result:"Passed"}),frame()')
  await evaluate("pass(5000)")
  assert.equal(await evaluate('document.querySelectorAll(".flight").length'),0)
  assert.ok(await evaluate("original.isConnected"))
  await evaluate('keypress($("card"),"Escape")')
  assert.ok(await evaluate("document.activeElement === original"))
  await evaluate("pass(600)")
  assert.ok(await evaluate("original.isConnected"))
  const {x,y} = await evaluate("original.getBoundingClientRect().toJSON()")
  await send("Input.dispatchMouseEvent",{type:"mouseMoved",x:x+20,y:y+10})
  await evaluate('$("message").focus()')
  await evaluate("pass(600)")
  assert.ok(await evaluate("original.isConnected"))
  // A row that is on its way out comes back when it gets the focus.
  const state = () => evaluate('[original.isConnected,original.classList.contains("leaving")]')
  await send("Input.dispatchMouseEvent",{type:"mouseMoved",x:800,y:120})
  await evaluate("pass(250)")
  assert.deepEqual(await state(),[true,true])
  await evaluate("original.focus(),pass(600)")
  assert.deepEqual(await state(),[true,false])
  await evaluate('$("message").focus(),pass(600)')
  assert.equal(await evaluate("original.isConnected"),false)
  // Nothing else holds this row, but its result is still on the way.
  await evaluate('window.third=document.querySelector("[data-key=t3]"),task(3,{claimed_by:"w3",state:"in_progress"}),agent(3),frame()')
  await evaluate('task(3,{state:"done",claimed_by:"w3",result:"Passed"}),frame()')
  await evaluate("pass(1700)")
  assert.deepEqual(await evaluate('[document.querySelectorAll(".flight").length > 0,third.isConnected]'),[true,true])
  await evaluate("pass(5000)")
  assert.equal(await evaluate("third.isConnected"),false)
  await evaluate('$("all-done").click()')
  assert.ok(await evaluate("original.isConnected && original.textContent.includes('Passed')"))
  assert.deepEqual(await evaluate("errors"),[])
})

test("With nothing running, the count gives the first queued task's reason as its row does",options,async t => {
  const {evaluate} = await desktop(t,1024,700,false)
  await evaluate("begin()")
  const shown = steps => evaluate(steps+",frame().then(() => [$('models').textContent,"+
    "document.querySelector('#tree .node[data-state=queued] .words')?.textContent])")
  for (const [steps,reason] of [
    ['task(1,{after:["t4"]}),task(2,{reason:"Agent limit reached"}),task(4,{state:"in_progress",claimed_by:"lead"})',"After t4"],
    ['task(1,{state:"done"})',"Agent limit reached"],
    ['row("queue",{paused:"Paused after 3 failures",running:0}),task(2)',"Paused"]
  ]) assert.deepEqual(await shown(steps),[reason,"Queued · "+reason])
  assert.equal((await shown('task(2,{state:"done"})'))[0],"No running agents")
  assert.deepEqual(await evaluate("errors"),[])
})

test("Resize, persisted preferences, keyboard traversal and viewer expansion",options,async t => {
  const {evaluate,send} = await desktop(t,1440,900)
  const widths = () => evaluate('["sidebar","chat","viewer"].map(id=>$(id).offsetWidth)')
  await evaluate("begin()")
  await evaluate('task(1,{state:"in_progress",claimed_by:"w1"}),agent(1),task(2,{parent_task_id:"t1"}),frame()')
  await evaluate('document.querySelector("[data-key=lead]").focus()')
  const key = (name,mod = false,shift = false) => evaluate("keypress(document.activeElement,"+JSON.stringify(name)+","+mod+","+shift+")")
  await key("ArrowDown")
  await key("ArrowRight")
  assert.equal(await evaluate("document.activeElement.dataset.key"),"t2")
  await key("ArrowLeft")
  await key("ArrowLeft")
  assert.equal(await evaluate('document.activeElement.getAttribute("aria-expanded")'),"false")
  await key("Home")
  await key("End")
  assert.equal(await evaluate("document.activeElement.dataset.key"),"t1")
  assert.equal(await evaluate('$("tree").querySelectorAll("[tabindex=\\"0\\"]").length'),1)
  await key("\\",true)
  assert.deepEqual(await widths(),[328,552,560])
  await key("\\",true,true)
  assert.deepEqual(await widths(),[52,360,1028])
  await key("b",true)
  assert.deepEqual(await widths(),[328,552,560])
  await evaluate('$("resize-side").focus()')
  await key("ArrowRight")
  assert.deepEqual(await widths(),[344,536,560])
  await evaluate('$("resize-view").focus()')
  await key("ArrowRight")
  assert.deepEqual(await widths(),[344,552,544])
  await evaluate('for (const id of ["resize-side","resize-view"]) $(id).dispatchEvent(new MouseEvent("dblclick"))')
  assert.deepEqual(await widths(),[328,552,560])
  for (const [type,x] of [["mousePressed",328],["mouseMoved",362],["mouseReleased",362]]) {
    await send("Input.dispatchMouseEvent",{type,x,y:100,button:"left",buttons:type === "mouseReleased" ? 0 : 1})
  }
  assert.deepEqual(await widths(),[362,518,560])
  await send("Emulation.setDeviceMetricsOverride",{width:960,height:700,mobile:false,deviceScaleFactor:1})
  await evaluate("frame()")
  assert.deepEqual(await widths(),[240,360,360])
  assert.equal(await evaluate('JSON.parse(localStorage.getItem("fern.layout.v1")).side'),362)
  await send("Emulation.setDeviceMetricsOverride",{width:580,height:480,mobile:false,deviceScaleFactor:1})
  await evaluate("frame()")
  assert.deepEqual(await widths(),[52,528,441])
  await key("\\",true,true)
  assert.deepEqual(await widths(),[52,528,528])
  await key("j",true)
  assert.deepEqual(await widths(),[52,528,0])
  assert.equal(await evaluate("document.activeElement.id"),"message")
  assert.deepEqual(await evaluate("errors"),[])
})

test("Only a referred question adds chat context, preserved until cleared, relayed or resolved",options,async t => {
  const {evaluate} = await desktop(t,1024,700,true)
  await evaluate("begin()")
  await evaluate('agent(1),task(1,{state:"in_progress",claimed_by:"w1"}),row("worker_state",{agent_id:"w1",state:"waiting",reason:"CI"}),frame()')
  assert.match(await evaluate('$("tree").textContent'),/Waiting on CI/)
  await evaluate('window.q=mail({from:"w1",to:"lead",kind:"question",text:"Use miles?"}),frame()')
  assert.equal(await evaluate('$("question").hidden'),true)
  await evaluate('chat("item",{item:{role:"assistant",id:"a",text:"Coder w1 asks, use miles?"}}),chat("done",{status:"completed"}),frame()')
  assert.equal(await evaluate('$("question").hidden'),true)
  await evaluate('mail({seq:q,from:"w1",to:"lead",kind:"question",text:"Use miles?",referred:true}),frame()')
  assert.equal(await evaluate('$("question").hidden'),false)
  await evaluate('mail({seq:q,from:"w1",to:"lead",kind:"question",text:"Use miles?"}),frame()')
  assert.equal(await evaluate('$("question").hidden'),true)
  await evaluate('mail({seq:q,from:"w1",to:"lead",kind:"question",text:"Use miles?",referred:true}),frame()')
  await evaluate('$("message").value="Yes, exactly.",$("message").oninput(),$("question").querySelector("button").click()')
  assert.equal(await evaluate('$("message").value'),"Yes, exactly.")
  await evaluate('$("composer").requestSubmit(),frame()')
  assert.match(await evaluate('daemon.calls.findLast(({op})=>op==="send").text'),/> Use miles\?\n\nYes, exactly\.$/)
  assert.equal(await evaluate('$("messages").textContent.includes("relayed")'),false)
  await evaluate('mail({from:"lead",to:"w1",kind:"answer",re:q,text:"Yes"}),frame()')
  assert.equal(await evaluate('$("question").hidden'),true)
  assert.match(await evaluate('$("messages").textContent'),/relayed your answer to w1/)
  await evaluate('window.q=mail({from:"w1",to:"lead",kind:"question",text:"Use feet?",referred:true}),frame()')
  await evaluate('chat("delta",{id:"b",text:"w1 asks, use feet?"}),frame()')
  await evaluate('keypress($("message"),"j",true),$("message").value="Keep this draft"')
  await evaluate('mail({from:"lead",to:"w1",kind:"answer",re:q,text:"No"}),frame()')
  assert.equal(await evaluate('$("message").value'),"Keep this draft")
  assert.match(await evaluate('$("question").textContent'),/The Orchestrator answered first/)
  await evaluate('$("question").querySelector("button").click()')
  assert.equal(await evaluate('$("question").hidden'),true)
  assert.deepEqual(await evaluate("errors"),[])
})

test("An answer that comes too late says who was first and still reaches the Orchestrator",options,async t => {
  const {evaluate} = await desktop(t,1024,700,true)
  const ask = async (n,text) => {
    await evaluate(`window.q=mail({from:"w${n}",to:"lead",kind:"question",text:"${text}",referred:true}),frame()`)
    await evaluate('$("question").querySelector("button").click()')
  }
  const type = text => evaluate(`$("message").value="${text}",$("message").oninput()`)
  const said = () => evaluate('$("messages").textContent')
  await evaluate("begin()")
  await evaluate('for (const n of [1,2,3]) agent(n),task(n,{state:"in_progress",claimed_by:"w"+n}); frame()')

  // Answered while the user still types. The draft keeps its question.
  await ask(1,"Use miles?")
  await type("Yes")
  await evaluate('mail({from:"lead",to:"w1",kind:"answer",re:q,text:"No"}),frame()')
  assert.match(await evaluate('$("question").textContent'),/Use miles\?.*The Orchestrator answered first/)
  await evaluate('$("composer").requestSubmit(),frame()')
  assert.match(await evaluate('$("outbox").textContent'),/Use miles\?.*Yes/)
  assert.equal(await evaluate('$("question").hidden'),true)
  assert.doesNotMatch(await said(),/relayed/)

  // Answered while the reply waits in the queue.
  await ask(2,"Use feet?")
  await type("Feet")
  await evaluate('$("composer").requestSubmit(),frame()')
  await evaluate('mail({from:"w3",to:"w2",kind:"answer",re:q,text:"Meters"}),frame()')
  assert.match(await said(),/w3 answered w2 before your reply arrived/)
  assert.doesNotMatch(await said(),/relayed/)

  // The worker finished without waiting for the reply.
  await ask(3,"Use yards?")
  await type("Yards")
  await evaluate('$("composer").requestSubmit(),frame()')
  await evaluate('mail({from:"w3",to:"lead",kind:"done",status:"idle",text:"Done"}),frame()')
  assert.match(await said(),/w3 finished before your reply arrived/)

  // The daemon refused the Orchestrator's answer, so it is no answer at all.
  await ask(1,"Use knots?")
  await type("Knots")
  await evaluate('$("composer").requestSubmit(),frame()')
  await evaluate('mail({from:"lead",to:"w1",kind:"answer",re:q,text:"Knots",rejected:["w1"]}),frame()')
  assert.doesNotMatch(await said(),/relayed|answered w1/)
  assert.deepEqual(await evaluate("errors"),[])
})

// This takes seconds, because the cost only shows with thousands of elements on the page.
test("A long chat takes updates without restyling the page",options,async t => {
  const {evaluate,send} = await desktop(t,1200,800)
  await evaluate(`(()=>{
    for (let i = 0; i < 1000; i++) daemon.past([{type:"turn",id:"q"+i,text:"Message "+i},
      {type:"item",item:{id:"a"+i,role:"assistant",text:"Message **"+i+"**\\n\\n- one\\n- two"}},{type:"done",status:"completed",ms:10}])
    daemon.start = () => 0
    daemon.show()
    return until(() => document.querySelectorAll("#messages .user").length === 1000)
  })()`)
  await evaluate(`(()=>{
    chat("turn",{id:"t",text:"Next"})
    document.body.offsetHeight
  })()`)
  assert.ok(await evaluate("document.querySelectorAll('#chat *').length") > 6000)
  await send("Performance.enable")
  const styled = async () => (await send("Performance.getMetrics")).metrics.find(m => m.name === "RecalcStyleDuration").value*1000
  const before = await styled()
  await evaluate(`(()=>{
    for (let i = 0; i < 40; i++) {
      const status = i%2 ? "completed" : "inProgress"
      chat("item",{item:{role:"activity",id:"t/tool"+(i>>1),kind:"commandExecution",text:"ls",status}})
      document.body.offsetHeight
    }
  })()`)
  // A :has() rule over every element cost 18 ms for each update here. It costs under 1 ms without.
  const each = (await styled()-before)/40
  assert.ok(each < 6,each+" ms of style per update")
})

test("Ending a client while it opens still closes its terminal",options,async t => {
  const {evaluate} = await desktop(t,1024,700)
  await evaluate(`(()=>{
    const invoke = window.__TAURI__.core.invoke
    window.opened = new Promise(resolve => { window.open_now = resolve })
    window.__TAURI__.core.invoke = (name,args) => name === "console_open" ?
      (calls.push({name,args}),opened) : invoke(name,args)
    $("launch").requestSubmit()
  })()`)
  const closes = () => evaluate('calls.filter(c=>c.name==="console_close").length')
  await evaluate('until(() => calls.some(c => c.name === "console_open"))')
  await evaluate('$("end-client").click(),$("confirm-close").close("end"),frame()')
  assert.equal(await closes(),1)
  await evaluate('open_now(run),frame()')
  assert.equal(await closes(),2)
  assert.deepEqual(await evaluate("errors"),[])
})

test("Chat sends decoded Markdown paths, folders and line ranges to the viewer",options,async t => {
  const {evaluate} = await desktop(t,1024,700)
  await evaluate("begin()")
  const links = ["src/a.ts:3-8","file:///project/a%20b.ts:4:12","src/a%20b.ts#L3-L8","docs/"]
  const text = links.map(href => "[Open]("+href+")").join(" ")
  await evaluate('chat("item",{item:{id:"links",role:"assistant",text:'+JSON.stringify(text)+'}}),frame()')
  await evaluate('document.querySelectorAll("#messages .fern-link").forEach(button=>button.click())')
  await evaluate('document.dispatchEvent(new CustomEvent("fern-link",{detail:{href:"src/bad%ZZ.ts"}}))')
  assert.deepEqual(await evaluate("requests.map(({key,run,...file})=>file)"),[
    {path:"src/a.ts",line:3,endLine:8},
    {path:"/project/a b.ts",line:4},
    {path:"src/a b.ts",line:3,endLine:8},
    {path:"docs/"}
  ])
  assert.equal(await evaluate('calls.some(c=>c.name==="open_reference")'),false)
  assert.deepEqual(await evaluate("errors"),[])
})

test("Chat routes workspace links and live requests to the viewer without replay",options,async t => {
  const {evaluate} = await desktop(t,1024,700)
  await evaluate("begin()")
  await evaluate('document.dispatchEvent(new CustomEvent("fern-link",{detail:{href:"src/main.rs#L3-L6"}}))')
  await evaluate('chat("view_request",{request:{path:"out.html",view:"render",line:2,endLine:5}})')
  await evaluate('chat("view_request",{replay:true,request:{path:"old.md"}})')
  assert.deepEqual(await evaluate("requests.map(({path,line,endLine})=>[path,line,endLine])"),
    [["src/main.rs",3,6],["out.html",2,5]])
  assert.ok(await evaluate("requests.every(request=>request.run===run)"))
  await evaluate('document.dispatchEvent(new CustomEvent("fern-link",{detail:{href:"https://example.com"}}))')
  assert.ok(await evaluate('$("reference").open'))
  assert.deepEqual(await evaluate("errors"),[])
})

test("Opening a diff during reduced-motion updates leaves the other rows flat",options,async t => {
  const {evaluate} = await desktop(t,1440,900,true)
  await evaluate("begin()")
  await evaluate(`(async()=>{
    for (const n of [1,3,2]) {
      task(n,{state:"in_progress",claimed_by:"w"+n,parent_task_id:n===3 ? "t1" : null})
      agent(n)
    }
    mail({from:"w3",to:"w1",kind:"note",text:"Checked"})
    await frame()
    chat("view_request",{request:{agent:"w1",view:"diff"}})
    await frame()
  })()`)
  assert.equal(await evaluate('$("viewer").hidden'),false)
  const rows = await evaluate(`Array.from(document.querySelectorAll("#tree [data-id^=w]"),row=>({
    id:row.dataset.id,
    background:getComputedStyle(row).backgroundColor,
    cue:getComputedStyle(row.querySelector(".state")).textDecorationLine
  }))`)
  assert.deepEqual(rows.map(row=>row.id),["w1","w3","w2"])
  for (const row of rows) {
    if (row.id !== "w1") assert.equal(row.background,"rgba(0, 0, 0, 0)")
    assert.equal(row.cue,"underline")
  }
  assert.equal(await evaluate('document.getAnimations().length'),0)
  assert.deepEqual(await evaluate("errors"),[])
})

test("An agent card names the recipients and offers only confirmed worktrees",options,async t => {
  const {evaluate} = await desktop(t,1024,700)
  await evaluate("begin()")
  await evaluate(`(async()=>{
    for (const n of [1,2,3]) {
      agent(n)
      task(n,{claimed_by:"w"+n,state:"in_progress",parent_task_id:n===1 ? null : "t1"})
    }
    mail({from:"lead",to:"*",kind:"note",text:"Meters",recipients:["w2","w1","w3"]})
    mail({from:"w1",to:"w2",kind:"answer",text:"Yes"})
    mail({from:"w3",to:"w2",kind:"note",text:"Check the heights"})
    mail({from:"w2",to:"w1",kind:"question",text:"Units?"})
    await frame()
    document.querySelector("[data-key=t3]").click()
  })()`)
  assert.match(await evaluate('$("card").innerText'),/Messages/)
  assert.equal(await evaluate('document.querySelectorAll("#card .route-line .to").length'),3)
  assert.match(await evaluate('document.querySelector("#card .route-line").innerText'),/w2/)
  assert.ok(await evaluate('$("changes").hidden && $("card").innerText.includes("Check the heights")'))
  await evaluate('$("close-card").click(),agent(3,{workspace:"own"}),frame()')
  await evaluate('document.querySelector("[data-key=t3]").click(),$("changes").click()')
  assert.equal(await evaluate('requests.at(-1).agent'),"w3")
  assert.equal(await evaluate('requests.at(-1).view'),"diff")
  assert.equal(await evaluate('requests.at(-1).title'),"Task 3")
  assert.deepEqual(await evaluate("errors"),[])
})

test("The card of a finished agent says when its worktree is gone and offers what is left",options,async t => {
  const {evaluate} = await desktop(t,1024,700)
  await evaluate("begin()")
  for (const [n,folder,group,line,offered] of [
    [1,"Uncommitted changes.",{removed:false,files:{a:"M"}},"Worktree kept. Uncommitted changes.",true],
    [2,null,{removed:true,files:{a:"M"}},"Worktree removed, branch kept.",true],
    [3,null,{removed:true,notice:"Worktree and branch removed."},"Worktree and branch removed.",false]
  ]) {
    const card = await evaluate(`(async()=>{
      daemon.groups = [${JSON.stringify({author:"w"+n,...group})}]
      agent(${n},{workspace:"own"})
      task(${n},{claimed_by:"w${n}",state:"in_progress"})
      await frame()
      document.querySelector("[data-key=t${n}]").click()
      task(${n},{claimed_by:"w${n}",state:"done",folder:${JSON.stringify(folder)}})
      await until(() => $("card-body").textContent.includes(${JSON.stringify(line)}))
      return {body:$("card-body").innerText,offered:!$("changes").hidden}
    })()`)
    assert.equal(card.offered,offered,line)
    assert.equal(card.body.split("\n").filter(text => /removed|kept/.test(text)).length,1)
  }
  assert.deepEqual(await evaluate("errors"),[])
})

test("The viewer button has its own icon and says whether it opens or closes",options,async t => {
  const expand = [...readFileSync(new URL("../ui/viewer.js",import.meta.url),"utf8").matchAll(/(?:expand|restore):"([^"]+)"/g)].map(([,path]) => path)
  assert.equal(expand.length,2)
  for (const width of [1440,700]) {
    const {evaluate,shot} = await desktop(t,width,800)
    const look = () => evaluate(`(()=>{
      const shape = id => Array.from($(id).querySelectorAll("svg")).filter(svg=>svg.getClientRects().length).map(svg=>svg.innerHTML)
      const svg = Array.from($("viewer-toggle").querySelectorAll("svg")).find(svg=>svg.getClientRects().length), style = getComputedStyle(svg)
      return {icon:shape("viewer-toggle"),side:shape("sidebar-toggle"),
        size:style.width,stroke:style.strokeWidth,fill:style.fill,near:(({width,strokeWidth}) => [width,strokeWidth])(getComputedStyle($("settings").querySelector("svg"))),name:$("viewer-toggle").ariaLabel,title:$("viewer-toggle").title,open:$("viewer-toggle").ariaExpanded}
    })()`)
    const closed = await look()
    await evaluate('$("viewer-toggle").click()')
    const open = await look()
    for (const state of [closed,open]) {
      assert.equal(state.icon.length,1)
      assert.ok(!state.side.includes(state.icon[0]))
      // The viewer draws its own expand and restore corners.
      for (const corners of expand) assert.ok(!state.icon[0].includes(corners))
      assert.deepEqual([state.size,state.stroke],state.near)
    }
    assert.notEqual(open.icon[0],closed.icon[0])
    assert.notEqual(open.fill,closed.fill)
    assert.deepEqual([closed.name,closed.open,open.name,open.open],["Open file viewer","false","Close file viewer","true"])
    assert.match(open.title,/^Close file viewer \((?:⌘|Ctrl\+)\\\)$/)
    await shot("viewer-icon-"+width)
  }
})
