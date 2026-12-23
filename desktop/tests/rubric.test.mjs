import assert from "node:assert/strict"
import {test} from "node:test"
import {chrome,desktop} from "./sidebar-page.mjs"

const options = {skip:chrome ? false : "Set CHROME_BIN to run Chromium",timeout:30000}

test("Before a report or grade, only the details show the rubric",options,async t => {
  const {evaluate} = await desktop(t,1100,750)
  await evaluate("begin()")
  await evaluate(`window.sheet = {state:"open",passed:0,total:1,returns:[],changes:[],
    criteria:[{id:"T1",area:"tests",pass:"The replay passes.",check:"Run replay.test.",result:null}]}
    window.showPair = state => {
      for (const n of [1,2]) {
        if (state === "in_progress") agent(n)
        task(n,{state,claimed_by:state === "queued" ? null : "w"+n,rubric:n === 1 ? sheet : null})
      }
      return frame()
    }
    window.taskRow = n => document.querySelector("[data-key=t"+n+"]")`)
  for (const state of ["queued","in_progress"]) {
    await evaluate(`showPair("${state}")`)
    assert.equal(await evaluate("taskRow(1).offsetHeight === taskRow(2).offsetHeight"),true)
    assert.doesNotMatch(await evaluate("taskRow(1).innerText + taskRow(1).ariaLabel"),/Not graded|0 of 1/)
    await evaluate("taskRow(1).click()")
    assert.match(await evaluate('$("card").innerText'),/The replay passes\./)
    await evaluate('$("close-card").click()')
  }
  await evaluate(`task(1,{state:"in_progress",claimed_by:"w1",rubric:{...sheet,criteria:[{...sheet.criteria[0],
    result:"pass",by:"lead",evidence:"Replay passed.",stale:true}]}}); frame()`)
  assert.match(await evaluate("taskRow(1).innerText"),/Outdated\s*0 of 1/)
  await evaluate("taskRow(1).click()")
  assert.match(await evaluate('document.querySelector(".rubric li").innerText'),/Outdated · Pass/)
  assert.equal(await evaluate('document.querySelector(".rubric h3 span").textContent'),"0 of 1 criterion passes")
  assert.equal(await evaluate('document.querySelector(".rubric-meter i").classList.contains("passed")'),false)
  assert.deepEqual(await evaluate("errors"),[])
})

test("A reported task stays out of history and blocks dependents until the last pass",options,async t => {
  const {evaluate,send} = await desktop(t,960,650,true,{stored:{"fern.layout.v1":{side:240}}})
  await evaluate("begin()")
  await evaluate(`(()=>{
    connection("connecting")
    for (let n = 1; n <= 10; n++) {
      agent(n)
      task(n,{state:"in_progress",claimed_by:"w"+n})
    }
    task(12,{after:["t11"]})
    agent(11)
    window.report = passed => {
      const criteria = Array.from({length:8},(_,i) => ({id:"T"+i,area:"tests",pass:"Test "+i+" passes.",
        check:"Run test "+i,...i < passed && {result:"pass",evidence:"Test "+i+" passed.",by:"lead"}}))
      task(11,{state:"done",claimed_by:"w11",rubric:{state:passed === 8 ? "accepted" : passed ? "grading" : "open",
        passed,total:8,criteria,returns:[],changes:[]}})
      return frame()
    }
    connection("live")
    return report(0)
  })()`)
  const key = key => send("Input.dispatchKeyEvent",{type:"keyDown",key,windowsVirtualKeyCode:{Enter:13,Escape:27,ArrowUp:38}[key]})
  await evaluate('document.querySelector("[data-key=t12]").focus()')
  await key("ArrowUp")
  const initial = await evaluate(`(()=>{
    window.target = document.activeElement
    window.position = () => [target.isConnected,target.getBoundingClientRect().top,target.offsetHeight,
      $("tree-scroll").scrollTop,document.querySelector("[data-key=t12]").offsetTop]
    return [target.dataset.key,target.innerText,getComputedStyle(target).outlineWidth,$("all-done").disabled,
      document.querySelector("[data-key=t12]").innerText,position()]
  })()`)
  assert.equal(initial[0],"t11")
  assert.match(initial[1],/Not graded/)
  assert.deepEqual(initial.slice(2,4),["2px",true])
  assert.match(initial[4],/After t11/)
  assert.ok(initial[5][3] > 0)
  await evaluate("report(7)")
  assert.equal(await evaluate("document.activeElement === target"),true)
  assert.match(await evaluate('target.innerText'),/Grading\s*7 of 8/)
  assert.match(await evaluate('$("tree-status").textContent'),/7 of 8 criteria pass/)
  const {nodes} = await send("Accessibility.getFullAXTree")
  assert.ok(nodes.some(n => n.role.value === "treeitem" && n.name.value.includes("7 of 8 criteria pass")))
  await key("Enter")
  assert.deepEqual(await evaluate('[$("card") === document.activeElement,getComputedStyle($("card")).outlineWidth]'),[true,"2px"])
  await evaluate('$("card").scrollTop = 120; report(8)')
  assert.deepEqual(await evaluate("position()"),initial[5])
  assert.deepEqual(await evaluate(`[$("card") === document.activeElement,$("card").scrollTop,
    $("card").innerText.includes("Test 7 passed."),$("all-done").textContent,
    document.getAnimations().length]`),[true,120,true,"1 done",0])
  assert.match(await evaluate('target.innerText'),/Accepted\s*8 of 8/)
  await key("Escape")
  assert.equal(await evaluate("document.activeElement === target"),true)
  assert.deepEqual(await evaluate("errors"),[])
})

test("Accepted work keeps its place and marks a second check until it passes or the fail is confirmed",options,async t => {
  const {evaluate} = await desktop(t,1280,800)
  await evaluate("begin()")
  await evaluate(`(()=>{
    connection("connecting")
    agent(1)
    window.review = (result,confirmed = null) => {
      const criteria = Array.from({length:8},(_,i) => ({id:"T"+i,area:"tests",pass:"Test "+i+" passes.",
        check:"Run test "+i,result:i ? "pass" : result,evidence:i || result === "pass" ? "Passed." : "Timeout.",
        by:"lead",confirmed:i ? null : confirmed}))
      task(1,{state:"done",claimed_by:"w1",rubric:{state:confirmed ? "failed" : "accepted",
        passed:result === "pass" ? 8 : 7,total:8,criteria,returns:[],changes:[]}})
      return frame()
    }
    review("fail")
    task(2,{after:["t1"]})
    connection("live")
    return frame()
  })()`)
  assert.match(await evaluate('document.querySelector("[data-type=history]").ariaLabel'),/1 done · Second check due/)
  await evaluate(`$("all-done").click()
    window.accepted = document.querySelector("[data-key=t1]")
    accepted.click()
    window.height = accepted.offsetHeight`)
  assert.match(await evaluate("accepted.ariaLabel"),/Accepted · 7 of 8 criteria pass · Second check due/)
  assert.deepEqual(await evaluate(`[accepted.querySelector(".recheck svg").checkVisibility(),
    document.querySelector(".rubric .recheck").innerText,document.querySelector("[data-key=t2] .state").textContent]`),
    [true,"Second check due","Queued"])
  assert.match(await evaluate('document.querySelector("[data-key=t2]").innerText'),/Ready/)
  assert.match(await evaluate('$("card").innerText'),/Unconfirmed fail/)
  await evaluate('review("pass")')
  assert.deepEqual(await evaluate('[document.querySelectorAll(".recheck").length,accepted.offsetHeight === height]'),[0,true])
  assert.match(await evaluate("accepted.innerText"),/Accepted\s*8 of 8/)
  await evaluate('review("fail")')
  assert.match(await evaluate('$("tree-status").textContent'),/Second check due/)
  await evaluate('review("fail",{by:"w2",evidence:"Timeout on retry."})')
  assert.equal(await evaluate('document.querySelector(".recheck")'),null)
  assert.match(await evaluate("accepted.innerText"),/Not accepted\s*7 of 8/)
  assert.match(await evaluate('document.querySelector("[data-key=t2]").innerText'),/After t1/)
  assert.deepEqual(await evaluate("errors"),[])
})

test("Details distinguish evidence, a second check, follow-ups, returns and rubric edits",options,async t => {
  const {evaluate} = await desktop(t,1280,850)
  await evaluate("begin()")
  await evaluate(`(()=>{
    agent(1)
    row("queue",{attempts:3})
    const old = {pass:"Block writes for under 2 s.",check:"Read the trace."}
    const criterion = {id:"C1",area:"correctness",pass:"Block writes for under 1 s.",check:"Run load.test.",
      by:"lead",result:"unknown",evidence:"The <trace> is missing.\\nRun the test again."}
    const changes = [{id:"C1",action:"changed",old,by:"lead",reason:"The user set a lower limit."},
      {id:"P2",action:"dropped",old:{pass:"Compress files.",check:"Check file size."},by:"w3",reason:"No file export."}]
    window.grade = (state,fields,returns=[],taskState="done",reason,attempt=1) => {
      task(1,{state:taskState,attempt,reason,claimed_by:"w1",rubric:{state,passed:0,total:1,
        criteria:[{...criterion,...fields}],changes,returns}})
      return frame()
    }
    return grade("grading")
  })()`)
  await evaluate('document.querySelector("[data-key=t1]").click()')
  const details = () => evaluate('document.querySelector(".rubric").innerText')
  const unknown = await details()
  for (const phrase of ["Unknown","Missing evidence blocks acceptance","C1","Changed","under 2 s",
    "under 1 s","The user set a lower limit.","P2","Dropped","Compress files.","No file export.",
    "Orchestrator","The <trace> is missing.\nRun the test again."]) assert.ok(unknown.includes(phrase),phrase)
  await evaluate(`window.fail={result:"fail",evidence:"1.2 s",follow_up:"Keep the pause <1 s. Run load.test again."}
    grade("grading",fail)`)
  const unconfirmed = await details()
  assert.match(unconfirmed,/Unconfirmed fail · A second check decides whether this goes back\./)
  assert.doesNotMatch(unconfirmed,/Follow-up|Keep the pause/)
  assert.match(await evaluate('document.querySelector("[data-key=t1]").ariaLabel'),/Unconfirmed fail/)
  await evaluate('window.failed={...fail,confirmed:{by:"w2",evidence:"1.3 s"}}; grade("failed",failed)')
  assert.match(await details(),/Not accepted/)
  assert.deepEqual(await evaluate(`[...document.querySelectorAll(".rubric li .fact")].slice(-3).map(p => p.textContent)`),
    ["Evidence 1.2 s","Confirmed w2 · 1.3 s","Follow-up Keep the pause <1 s. Run load.test again."])
  await evaluate(`window.past=[{agent:"w1",failed:[
    {id:"C1",evidence:"1.2 s on build 9.",follow_up:"Shorten the write lock."},
    {id:"P2",evidence:"Files were uncompressed.",follow_up:null}
  ]}]
    grade("open",{...failed,stale:true,follow_up:null},past,"in_progress",null,2)`)
  const returned = await details()
  assert.match(returned,/Returned/)
  assert.match(returned,/Return 1 · w1\s*C1\s*Shorten the write lock\.\s*P2\s*Files were uncompressed\./)
  assert.doesNotMatch(returned,/build 9|Follow-up/)
  assert.match(returned,/Outdated · Fail/)
  assert.match(await evaluate('$("card").innerText'),/Attempt 2 of 3/)
  await evaluate('row("queue",{attempts:5}); frame()')
  assert.match(await evaluate('$("card").innerText'),/Attempt 2 of 5/)
  // Retries after a crash consume attempts without adding a return.
  await evaluate(`past[0].failed[1].follow_up = ""
    grade("failed",failed,past,"done","Not accepted, attempts used up",5)`)
  assert.match(await details(),/P2\s*Files were uncompressed\./)
  assert.match(await evaluate('$("card").innerText'),/Attempt 5 of 5/)
  assert.match(await details(),/Limit reached.*You decide/)
  assert.equal(await evaluate('$("all-done").disabled'),true)
  await evaluate('task(1,{state:"done",claimed_by:"lead",rubric:{state:"not_graded",by:"lead"}}); frame()')
  assert.match(await evaluate('$("card").innerText'),/Not graded, done by the Orchestrator/)
  assert.equal(await evaluate('document.querySelectorAll(".rubric,.rubric-score").length'),0)
  assert.deepEqual(await evaluate("errors"),[])
})

test("Each basis precedes the check and edits show only changes of basis",options,async t => {
  const {evaluate} = await desktop(t,1280,850)
  await evaluate("begin()")
  await evaluate(`(()=>{
    const project = {kind:"project",text:"AGENTS.md"}
    const limit = s => ({kind:"task",text:"Writes pause for less than "+s+" s"})
    const criteria = [
      {id:"C1",area:"performance",pass:"Writes pause for under 1 s.",basis:limit(1),check:"Read the trace."},
      {id:"P1",area:"project",pass:"The diff includes a test.",basis:project,check:"Read the diff."},
      {id:"T1",area:"tests",pass:"Tests pass.",basis:{kind:"practice",text:"Existing tests pass"},check:"Run tests."},
      {id:"L1",area:"tests",pass:"The report exists.",check:"Read the report."}
    ]
    const changes = [
      {id:"C1",action:"changed",old:{pass:"Writes never pause.",basis:project,check:"Read the trace."},reason:"Allow a pause."},
      {id:"C1",action:"changed",old:{pass:"Pause under 2 s.",basis:limit(2),check:"Read the trace."},reason:"Shorter limit."},
      {id:"T1",action:"changed",old:{...criteria[2],basis:{...criteria[2].basis},check:"Run CI."},reason:"Run locally."}
    ]
    task(1,{brief:limit(1).text,rubric:{state:"open",passed:0,total:4,criteria,changes,returns:[]}})
    return frame()
  })()`)
  await evaluate('document.querySelector("[data-key=t1]").click()')
  const facts = await evaluate(`[...document.querySelectorAll(".rubric li")].map(li =>
    [...li.querySelectorAll("p")].map(p => p.textContent))`)
  assert.deepEqual(facts[0],["Writes pause for under 1 s.",'Basis Task: "Writes pause for less than 1 s"',"Check Read the trace."])
  assert.equal(facts[1][1],"Basis Project: AGENTS.md")
  assert.equal(facts[2][1],"Basis Common practice: Existing tests pass")
  assert.deepEqual(facts[3],["The report exists.","Check Read the report."])
  assert.deepEqual(await evaluate(`[...document.querySelectorAll(".revision .fact")].map(p => p.textContent)
    .filter(text => text.includes(" basis "))`),["Previous basis Project: AGENTS.md",'New basis Task: "Writes pause for less than 2 s"',
    'Previous basis Task: "Writes pause for less than 2 s"','New basis Task: "Writes pause for less than 1 s"'])
  assert.deepEqual(await evaluate(`[...document.querySelectorAll(".fact code")].map(code =>
    [code.textContent,getComputedStyle(code).fontFamily === getComputedStyle(document.querySelector("h4 code")).fontFamily])`),
    [["AGENTS.md",true],["AGENTS.md",true]])
  assert.deepEqual(await evaluate("errors"),[])
})

test("The list and bar put blockers first on open and keep their order through grade changes",options,async t => {
  const {evaluate,send} = await desktop(t,1024,760)
  await evaluate("begin()")
  await evaluate(`(()=>{
    agent(1)
    window.showGrades = recheck => {
      const results = ["pass",null,"unknown","fail",...(recheck ? ["pass","pass","fail"] : ["fail","fail","pass"])]
      const criteria = results.map((result,i) => ({id:"C"+i,area:"tests",pass:"Test "+i+" passes.",
        check:"Run test "+i,result,by:result && "lead",evidence:result && "Evidence "+i,
        confirmed:result==="fail" && i!==3 ? {by:"w2",evidence:"Failed again."} : null}))
      task(1,{state:"done",claimed_by:"w1",rubric:{state:"failed",passed:recheck ? 3 : 2,
        total:7,criteria,returns:[],changes:[]}})
      return frame()
    }
    return showGrades(false)
  })()`)
  const order = () => evaluate(`[...document.querySelectorAll(".rubric li h4 code")].map(c => c.textContent).join(" ")`)
  const toggle = () => evaluate('document.querySelector("[data-key=t1]").click()')
  await toggle()
  const first = "C4 C5 C3 C2 C1 C0 C6"
  assert.equal(await order(),first)
  const bar = () => evaluate(`[...document.querySelectorAll(".rubric-meter i")].map(n => n.classList.contains("passed"))`)
  assert.deepEqual(await bar(),[false,false,false,false,false,true,true])
  const {x,y} = await evaluate('document.querySelector(".rubric li code").getBoundingClientRect().toJSON()')
  await send("Input.dispatchMouseEvent",{type:"mouseMoved",x:x+4,y:y+4})
  await evaluate("showGrades(true)")
  assert.equal(await evaluate('document.querySelector(".rubric li:hover code")?.textContent'),"C4")
  assert.equal(await order(),first)
  assert.deepEqual(await bar(),[true,true,false,false,false,true,false])
  await toggle()
  await toggle()
  assert.equal(await order(),"C6 C3 C2 C1 C0 C4 C5")
})

test("Sixteen criteria keep full sentences, quotes and evidence at 390 px and the deepest sidebar indent",options,async t => {
  const {evaluate} = await desktop(t,390,844)
  await evaluate("begin()")
  const sizes = await evaluate(`(async()=>{
    $("sidebar-toggle").click()
    for (let n = 1; n < 4; n++) {
      agent(n)
      task(n,{state:"in_progress",claimed_by:"w"+n,parent_task_id:n > 1 ? "t"+(n-1) : null})
    }
    const quote = "q".repeat(300)
    const criteria = Array.from({length:16},(_,i) => ({id:"T"+i,area:"compatibility",pass:"p".repeat(300),basis:{kind:"task",text:quote},
      check:"c".repeat(300),by:"w2",result:"pass",stale:true,evidence:"x".repeat(1000)}))
    agent(4)
    const update = (state,passed) => task(4,{parent_task_id:"t3",claimed_by:"w4",state:"done",brief:quote,
      rubric:{state,passed,total:16,criteria,returns:[],changes:[]}})
    update("open",0)
    await frame()
    const row = document.querySelector("[data-key=t4]")
    const height = row.offsetHeight
    criteria.forEach((c,i) => Object.assign(c,{stale:false,result:i ? "pass" : "fail"}))
    update("grading",15)
    await frame()
    row.click()
    const issues = [...document.querySelectorAll("#sidebar,#tree-scroll,.rubric-score,#card,.rubric *")]
      .filter(n => n.clientWidth && n.scrollWidth > n.clientWidth).map(n => n.id || n.className || n.tagName)
    const items = [...document.querySelectorAll(".rubric li")]
    return [$("sidebar").clientWidth,row.querySelector(".rubric-score").innerText,row.offsetHeight === height,items.length,
      items.every(li => li.querySelector(".condition").innerText.length === 300 &&
        li.querySelector(".condition + .fact").textContent === 'Basis Task: "'+quote+'"' &&
        li.querySelector(".fact:last-child span:last-child").innerText.length === 1000),issues]
  })()`)
  assert.deepEqual(sizes,[240,"Unconfirmed fail\n15 of 16",true,16,true,[]])
  assert.deepEqual(await evaluate("errors"),[])
})
