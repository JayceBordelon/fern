import assert from "node:assert/strict"
import {test} from "node:test"
import {chrome,desktop} from "./sidebar-page.mjs"

const options = {skip:chrome ? false : "Set CHROME_BIN to run Chromium",timeout:30000}

function geometry() {
  const issues = []
  const scroll = $("tree-scroll"), tree = $("tree")
  const rows = Array.from(tree.querySelectorAll(".node"))
  const box = scroll.getBoundingClientRect()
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
      'css.textContent="* {scrollbar-width:auto!important} * {scrollbar-color:auto!important} #tree-scroll, #activity, #transcript {scrollbar-gutter:stable} ::-webkit-scrollbar {width:15px!important}"\n'+
      'document.head.append(css)\nawait frame()')
    assert.equal(await evaluate('$("tree-scroll").offsetWidth-$("tree-scroll").clientWidth'),15)
    await measure("forced 15px scrollbar")
    await evaluate('$("activity-toggle").click()')
    await measure("message list")
    await evaluate('$("activity-toggle").click()')
    await evaluate('$("fold").click()')
    await measure("folded")
    assert.ok(await evaluate('document.querySelector(".node .badge") !== null'))
    assert.equal(await evaluate("document.getAnimations().length"),0)
    assert.equal(await evaluate('$("recents").title'),"Finish this reply first")
    assert.equal(await evaluate('$("compose").title'),"Finish this reply first")
    await evaluate('$("sidebar-toggle").click()')
    assert.equal(await evaluate('$("sidebar").offsetWidth'),52)
    assert.equal(await evaluate('$("sidebar-toggle").getAttribute("aria-expanded")'),"false")
    await evaluate('$("rail-reply").click()')
    assert.equal(await evaluate('document.activeElement.id'),"message")
    assert.equal(await evaluate('$("question").hasAttribute("data-context")'),true)
    await evaluate('keypress($("message"),"Escape")')
    assert.equal(await evaluate('$("question").hasAttribute("data-context")'),false)
    assert.equal(await evaluate('calls.some(c=>c.args?.action?.type === "stop")'),false)
  })
}

test("Pickup holds position and settlement waits for focus, a card and the pointer",options,async t => {
  const {evaluate,send} = await desktop(t,1024,700,false)
  await evaluate("begin()")
  await evaluate('task(1),task(2),task(3),frame()')
  await evaluate('window.original=document.querySelector("[data-key=t2]"),window.topY=original.offsetTop')
  await evaluate('task(2,{claimed_by:"w2",state:"in_progress"}),agent(2),frame()')
  assert.equal(await evaluate('document.querySelector("[data-key=t2]") === original && original.offsetTop === topY'),true)
  assert.equal(await evaluate('document.querySelectorAll(".travel").length'),1)
  await evaluate('original.focus(),keypress(original,"Enter")')
  assert.equal(await evaluate('$("card").hidden'),false)
  await evaluate('task(2,{state:"done",claimed_by:"w2",result:"Passed"}),frame()')
  const wait = ms => new Promise(resolve => setTimeout(resolve,ms))
  await wait(1530)
  assert.ok(await evaluate("original.isConnected"))
  await evaluate('keypress($("card"),"Escape")')
  assert.ok(await evaluate("document.activeElement === original"))
  await wait(350)
  assert.ok(await evaluate("original.isConnected"))
  const {x,y} = await evaluate("original.getBoundingClientRect().toJSON()")
  await send("Input.dispatchMouseEvent",{type:"mouseMoved",x:x+20,y:y+10})
  await evaluate('$("message").focus()')
  await wait(400)
  assert.ok(await evaluate("original.isConnected"))
  await send("Input.dispatchMouseEvent",{type:"mouseMoved",x:800,y:120})
  await wait(750)
  assert.equal(await evaluate("original.isConnected"),false)
  await evaluate('$("all-done").click()')
  assert.ok(await evaluate("original.isConnected && original.textContent.includes('Passed')"))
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
  const {evaluate} = await desktop(t,1024,700,true,{model:"claude-opus-5-5",effort:"high"})
  assert.equal(await evaluate('$("model").value'),"claude-opus-5-6")
  assert.equal(await evaluate('$("effort").value'),"high")
  assert.match(await evaluate('$("receipt").textContent'),/Opus 5.6/)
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
  assert.match(await evaluate('calls.filter(c=>c.name==="chat_action").at(-1).args.action.text'),/> Use miles\?\n\nYes, exactly\.$/)
  assert.equal(await evaluate('$("messages").textContent.includes("relayed")'),false)
  await evaluate('mail({from:"lead",to:"w1",kind:"answer",re:q,text:"Yes"}),frame()')
  assert.equal(await evaluate('$("question").hidden'),true)
  assert.match(await evaluate('$("messages").textContent'),/relayed your answer to w1/)
  await evaluate('window.q=mail({from:"w1",to:"lead",kind:"question",text:"Use feet?",referred:true}),frame()')
  await evaluate('chat("delta",{id:"b",text:"w1 asks, use feet?"}),frame()')
  await evaluate('keypress($("message"),"j",true),$("message").value="Keep this draft"')
  await evaluate('mail({from:"lead",to:"w1",kind:"answer",re:q,text:"No"}),frame()')
  assert.equal(await evaluate('$("message").value'),"Keep this draft")
  assert.equal(await evaluate('$("question").hidden'),true)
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
  assert.ok(await evaluate("requests.every(request=>request.run===run && request.key)"))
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

test("The four exchanges show arrowheads, retain a chosen path and offer only confirmed worktrees",options,async t => {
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
    $("activity-toggle").click()
    document.querySelectorAll(".event")[1].click()
  })()`)
  assert.equal(await evaluate('document.querySelectorAll(".event").length'),4)
  assert.ok(await evaluate('[...document.querySelectorAll(".event .route-line svg")].every(svg=>svg.clientWidth>0)'))
  assert.deepEqual(await evaluate('[...document.querySelectorAll(".lit")].map(el=>el.dataset.id)'),["w2","w3"])
  await evaluate('mail({from:"w1",to:"lead",kind:"note",text:"Done"}),frame()')
  assert.equal(await evaluate('document.querySelector(".flight").dataset.from'),"w3")
  assert.equal(await evaluate('document.querySelectorAll(".route-head").length'),1)
  assert.equal(await evaluate('document.querySelectorAll(".travel").length'),0)
  await evaluate('document.querySelector("#activity .preview").click(),frame()')
  assert.ok(await evaluate('$("changes").hidden && $("card").innerText.includes("Check the heights")'))
  await evaluate('$("close-card").click(),agent(3,{workspace:"own"}),frame()')
  await evaluate('document.querySelector("[data-key=t3]").click(),$("changes").click()')
  assert.equal(await evaluate('requests.at(-1).agent'),"w3")
  assert.equal(await evaluate('requests.at(-1).view'),"diff")
  assert.equal(await evaluate('requests.at(-1).title'),"Task 3")
  assert.deepEqual(await evaluate("errors"),[])
})
