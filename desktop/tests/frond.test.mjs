import assert from "node:assert/strict"
import {describe,test} from "node:test"
import {chrome,desktop} from "./sidebar-page.mjs"

const options = {skip:chrome ? false : "Set CHROME_BIN to run Chromium",timeout:30000}
const roster = async (t,count = 6,width = 1360,reduce = false) => {
  const page = await desktop(t,width,880,reduce)
  await page.evaluate(`(async()=>{
    await begin()
    window.populate = () => {
      connection("connecting")
      for (let n=1;n<=${count};n++) {
        agent(n)
        task(n,{state:"in_progress",claimed_by:"w"+n,parent_task_id:n===3 ? "t2" : n===4 ? "t3" : null})
      }
      connection("live")
    }
    window.note = (from="w1",to="w2",text="Map") => mail({from,to,text,kind:"note"})
    window.lit = () => [...document.querySelectorAll("#tree .lit")].map(row => row.dataset.id)
    window.active = () => [...document.querySelectorAll(".flight:not(.leaving)")].map(n => n.dataset.from)
    window.first = selector => document.querySelector(selector)
    populate()
    await frame()
    await frame()
  })()`)
  page.run = code => page.evaluate(`(async()=>{ ${code}
    await frame()
    await frame()
    return errors
  })()`).then(errors => assert.deepEqual(errors,[]))
  return page
}

describe("Frond interruptions and traffic",{concurrency:4},() => {

test("An answer arriving midflight and a third turn leave in order, even with reduced motion",options,async t => {
  for (const reduce of [false,true]) {
    const page = await roster(t,6,1360,reduce)
    await page.run('window.q=mail({from:"w5",to:"w6",kind:"question",text:"Units?"})')
    await page.run('mail({from:"w6",to:"w5",kind:"answer",re:q,text:"Meters"}); note("w5","w6","Thanks")')
    assert.deepEqual(await page.evaluate('active()'),["w5"])
    assert.equal(await page.evaluate('first(".flight").dataset.kind'),"question")
    assert.equal(await page.evaluate('first(".flight").matches(".moving")'),!reduce)
    assert.deepEqual(await page.until('active().length > 1','active()'),["w5","w6"])
    assert.equal(await page.evaluate('first(".flight:last-child").dataset.kind'),"answer")
    assert.deepEqual(await page.until('active().length > 2','active()'),["w5","w6","w5"])
    assert.equal(await page.evaluate('first(".flight").matches(".superseded")'),true)
    if (reduce) assert.equal(await page.evaluate('$("flights").getAnimations({subtree:true}).length'),0)
  }
})

test("Six simultaneous notes travel three at a time, each in its original direction",options,async t => {
  const page = await roster(t,8)
  await page.run(`
    window.pairs=[["w2","w3"],["w4","w5"],["w1","lead"],["w6","w7"],["w5","w4"],["lead","w1"]]
    window.routes=()=>[...document.querySelectorAll(".flight")].map(n=>[n.dataset.from,n.dataset.to])
    for (const [from,to] of pairs) note(from,to)
  `)
  const pairs = await page.evaluate("pairs")
  assert.deepEqual(await page.evaluate("routes()"),pairs.slice(0,3))
  assert.deepEqual(await page.until("routes().length > 5","routes()"),pairs)
})

test("The largest burst that is not grouped sends every message on its own trip",options,async t => {
  const page = await roster(t)
  await page.run(`
    window.trips=[]
    new MutationObserver(records => {
      for (const {addedNodes} of records) for (const n of addedNodes) trips.push([n.dataset.from,n.dataset.to,n.querySelector(".batch")?.textContent])
    }).observe($("flights"),{childList:true})
    for (let i=0;i<5;i++) note("w"+(1+i%2),"w"+(3+i%2),"Note "+i)
  `)
  assert.deepEqual(await page.until("trips.length > 4","trips"),[1,2,1,2,1].map(n => ["w"+n,"w"+(n+2),null]))
})

for (const size of [6,1000]) test(`One frame of ${size} messages accounts for every note`,options,async t => {
  const page = await roster(t)
  await page.run(`
    window.pending=new Set()
    const start=setTimeout, cancel=clearTimeout
    window.setTimeout=(fn,ms,...args)=>{
      const id=start(()=>{pending.delete(id);fn(...args)},ms)
      pending.add(id)
      return id
    }
    window.clearTimeout=id=>{pending.delete(id);cancel(id)}
    for(let i=0;i<${size};i++)note("w"+(1+i%3),"w"+(4+i%3),"Note "+i)
  `)
  const groups = await page.evaluate(`[...document.querySelectorAll(".flight")].map(n=>
    [n.dataset.from,n.dataset.to,n.querySelector(".batch").textContent])`)
  assert.deepEqual(groups,[0,1,2].map(i=>["w"+(i+1),"w"+(i+4),"×"+Math.ceil((size-i)/3)]))
  assert.equal(await page.evaluate('new Set(lit()).size'),6)
  await page.run('first("[data-key=t1]").click()')
  assert.equal(await page.evaluate('document.querySelectorAll("#card section").length'),Math.ceil(Math.min(60,size)/3))
  assert.deepEqual(await page.until('!$("flights").childElementCount','[active(),lit(),pending.size]'),[[],[],0])
})

test("A broadcast reaches all 100 recipients and exposes the lower branches on scroll",options,async t => {
  const page = await roster(t,100)
  await page.run(`mail({from:"lead",to:"*",kind:"note",text:"Check dates",
    recipients:Array.from({length:100},(_,i)=>"w"+(i+1))})`)
  assert.ok(await page.evaluate('lit().includes("w1") && !lit().includes("w100")'))
  assert.ok(await page.evaluate('document.querySelectorAll(".shoot").length < 20'))
  const rings = () => page.evaluate(`["lead","t1","t100"].map(key=>
    getComputedStyle(first("[data-key="+key+"] .face"),"::after").animationPlayState)`)
  assert.deepEqual(await rings(),["running","running","paused"])
  const reached = await page.evaluate(`(async()=>{
    const s = $("tree-scroll"), seen = new Set(lit())
    for (let top=0;top<s.scrollHeight;top+=s.clientHeight-120) {
      s.scrollTop=top
      await frame()
      for (const id of lit()) seen.add(id)
    }
    return seen.size
  })()`)
  assert.equal(reached,101)
  assert.deepEqual(await rings(),["running","paused","running"])
  assert.ok(await page.evaluate(`[...document.querySelectorAll(".target")].some(target=>{
    const rim=target.querySelector(".lip").getBoundingClientRect()
    const disc=first("[data-key=t100] .face").getBoundingClientRect()
    return Math.abs(rim.left-disc.left)<3 && Math.abs(rim.bottom-disc.top-disc.height/2)<6
  })`))
  assert.deepEqual(await page.evaluate("errors"),[])
})

test("A nested message follows a fold and unfold without taking a second trip",options,async t => {
  const page = await roster(t)
  await page.run('note("w1","w4"); await frame(); window.original=first(".flight")')
  assert.deepEqual(await page.evaluate("lit()"),["w1","w4"])
  await page.run('first("[data-key=t2] .toggle").click()')
  assert.deepEqual(await page.evaluate("lit()"),["w1","w2"])
  await page.run('first("[data-key=t2] .toggle").click()')
  assert.deepEqual(await page.evaluate("lit()"),["w1","w4"])
  assert.ok(await page.evaluate(`original===first(".flight") && parseFloat(getComputedStyle(first(".shoot")).getPropertyValue("--age"))>0`))
})

test("A late participant joins the existing flight and a removed recipient leaves no marks",options,async t => {
  const page = await roster(t)
  await page.run('note("w7","w1"); await frame(); window.original=first(".flight")')
  assert.equal(await page.evaluate('!!first(".shoot")'),false)
  await page.run('agent(7,{model:"gpt-6.3-astra"}); task(7,{state:"in_progress",claimed_by:"w7"})')
  assert.equal(await page.evaluate('original.dataset.family'),"gpt")
  assert.ok(await page.evaluate('original.querySelector(".stalk") !== null'))
  await page.run('task(1,{state:"queued"})')
  assert.equal(await page.evaluate('original.querySelector(".stalk")'),null)
  assert.deepEqual(await page.evaluate("lit().includes('w1')"),false)
})

test("A result that arrives during travel holds the row through delivery and fade",options,async t => {
  const page = await roster(t)
  await page.run('note("w1","w5"); await frame(); window.original=first(".stalk")')
  await page.run('task(5,{state:"done",claimed_by:"w5",result:"Passed"})')
  assert.ok(await page.evaluate('original.isConnected && first("[data-key=t5]").dataset.state==="done"'))
  assert.ok(await page.until('first(".flight.leaving")','!!first("[data-key=t5]")'),"the row left before its message")
  await page.until('!first("[data-key=t5]")')
})

test("Switching chats drops active and queued traffic, reopening and reconnecting do not replay it",options,async t => {
  const page = await roster(t)
  await page.run(`window.followRun = id => document.dispatchEvent(new CustomEvent("fern-follow",{detail:id}))
    window.seq1=note(); note("w2","w1")`)
  await page.run('followRun("r"+"b".repeat(32))')
  assert.deepEqual(await page.evaluate('[active(),lit()]'),[[],[]])
  await page.run(`followRun(run); populate()
    mail({from:"w1",to:"w2",kind:"note",text:"Map",seq:seq1},true)`)
  await page.run(`connection("disconnected"); connection("connecting")
    for (const seq of [seq1+9,seq1+7,seq1+9]) mail({seq,from:"w1",to:"w2",kind:"note",text:"Old"},true)
    connection("live")`)
  await page.run(`for (const seq of [seq1,seq1+9,seq1+8]) mail({seq,from:"w1",to:"w2",kind:"note",text:"Late"})`)
  assert.deepEqual(await page.evaluate('[active(),lit()]'),[[],[]])
  // A reply leaves once its note has landed. Anything still queued would leave no later.
  await page.run('for (const [i,from,to] of [[10,"w3","w4"],[11,"w4","w3"]]) mail({seq:seq1+i,from,to,kind:"note",text:"New"})')
  assert.deepEqual(await page.until('active().includes("w4")','active()'),["w3","w4"])
})

test("Collapsing the sidebar or using a rail suppresses motion until the overlay is open",options,async t => {
  const page = await roster(t)
  await page.run('note(); $("sidebar-toggle").click()')
  assert.ok(await page.evaluate('$("outline").hidden'))
  await page.run('note("w3","w4")')
  assert.deepEqual(await page.evaluate("active()"),[])
  await page.send("Emulation.setDeviceMetricsOverride",{width:690,height:760,deviceScaleFactor:1,mobile:false})
  await page.run('note("w4","w5")')
  assert.deepEqual(await page.evaluate("active()"),[])
  await page.run('$("rail-show").click()')
  assert.ok(await page.evaluate('document.body.hasAttribute("data-overlay")'))
  assert.deepEqual(await page.evaluate("active()"),[])
  await page.run('note("w5","w6")')
  assert.deepEqual(await page.evaluate("active()"),["w5"])
})

test("A hidden window discards active and queued travel and shows only fresh messages on return",options,async t => {
  const page = await roster(t)
  await page.run('note(); note("w2","w1")')
  await page.run(`window.visibility = hidden => {
    Object.defineProperty(document,"hidden",{configurable:true,value:hidden})
    document.dispatchEvent(new Event("visibilitychange"))
  }
  visibility(true); note("w4","w5"); visibility(false)`)
  assert.deepEqual(await page.evaluate('[active(),lit()]'),[[],[]])
  await page.run('note("w5","w6"); note("w6","w5")')
  assert.deepEqual(await page.until('active().includes("w6")',"active()"),["w5","w6"])
})

test("Scroll and resize keep the stem anchored with either endpoint offscreen",options,async t => {
  const page = await roster(t,30)
  await page.run('note("w1","w29"); await frame(); window.stem=first(".stalk"); window.anim=stem.getAnimations()[0]')
  const check = `(()=>{
    const point = at => new DOMPoint(...at).matrixTransform(stem.getScreenCTM())
    const distance = (at,key) => {
      const p=stem.getPointAtLength(at), q=point([p.x,p.y])
      const r=first("[data-key="+key+"] .face").getBoundingClientRect()
      return Math.hypot(q.x-r.left-r.width/2,q.y-r.top-r.height/2)-r.width/2
    }
    return [distance(0,"t1"),distance(stem.getTotalLength(),"t29")].every(n=>Math.abs(n-1)<.1)
  })()`
  assert.ok(await page.evaluate(check))
  await page.run('$("tree-scroll").scrollTop=9999; document.body.style.setProperty("--side","266px")')
  assert.ok(await page.evaluate(check))
  assert.ok(await page.evaluate('stem.isConnected && stem.getAnimations()[0]===anim'))
  await page.run('$("tree-scroll").scrollTop=0; document.body.style.setProperty("--side","420px")')
  assert.ok(await page.evaluate(check))
})

test("A theme change during travel preserves its timing, at double zoom with very long titles",options,async t => {
  const page = await roster(t,6,2100)
  await page.run(`document.body.style.zoom=2
    document.body.style.setProperty("--side","266px")
    task(2,{state:"in_progress",claimed_by:"w2",title:"A".repeat(15000)})`)
  await page.run('note(); await frame(); window.line=first(".stalk"); window.anim=line.getAnimations()[0]; window.ink=getComputedStyle(line).stroke')
  await page.run('document.documentElement.dataset.appearance="light"')
  assert.ok(await page.evaluate('line.isConnected && anim===line.getAnimations()[0] && getComputedStyle(line).stroke!==ink'))
  assert.ok(await page.evaluate(`(()=>{
    const title=first("[data-key=t2] .ell"), face=first("[data-key=t2] .face").getBoundingClientRect()
    const tip=line.getPointAtLength(line.getTotalLength()).matrixTransform(line.getScreenCTM())
    const gap=Math.hypot(tip.x-face.left-face.width/2,tip.y-face.top-face.height/2)-face.width/2
    return Math.abs(gap-2)<1 && title.scrollWidth>title.clientWidth && $("tree-scroll").scrollWidth<=$("tree-scroll").clientWidth
  })()`))
})

test("Rendered messages release their drawings, highlights, timers and listeners",options,async t => {
  const page = await roster(t)
  const result = await page.evaluate(`(async()=>{
    const pending=new Set(), native=setTimeout, cancel=clearTimeout, events=EventTarget.prototype
    const add=events.addEventListener, remove=events.removeEventListener
    let listeners=0, drawn=0
    const observer=new MutationObserver(records=>{
      for (const record of records) drawn+=record.addedNodes.length
    })
    observer.observe($("flights"),{childList:true})
    // Shorten the lifetime only. Every message goes through the real bridge,
    // the next animation frame and the same cleanup as a normal delivery.
    window.setTimeout=(fn,ms,...args)=>{
      const id=native(()=>{
        pending.delete(id)
        fn(...args)
      },[640,1640,360].includes(ms)?1:ms)
      pending.add(id)
      return id
    }
    window.clearTimeout=id=>{pending.delete(id);cancel(id)}
    events.addEventListener=function(...args){listeners++;return add.apply(this,args)}
    events.removeEventListener=function(...args){listeners--;return remove.apply(this,args)}
    for(let i=0;i<30;i++){
      note("w5","w6","Trail "+i)
      await new Promise(requestAnimationFrame)
    }
    for (const end=performance.now()+5000;performance.now()<end && ($("flights").childElementCount || pending.size);)
      await new Promise(requestAnimationFrame)
    observer.disconnect()
    return {drawn,listeners,timers:pending.size,nodes:$("flights").childElementCount,
      marks:document.querySelectorAll(".lit,.receiver").length,errors}
  })()`)
  assert.deepEqual(result,{drawn:30,listeners:0,timers:0,nodes:0,marks:0,errors:[]})
})

test("A peer answer returns to the asker after escalation and a rejected reply",options,async t => {
  const page = await roster(t)
  await page.run(`
    window.q=mail({kind:"question",from:"w4",to:"w5",text:"Which trail?"},true)
    window.passed=mail({kind:"question",from:"w4",to:"lead",text:"Which trail?",escalated_from:q,referred:true},true)
  `)
  assert.equal(await page.evaluate('$("question").hidden'),false)
  await page.run('mail({kind:"answer",from:"lead",to:"w4",text:"West",re:passed,rejected:["w4"]})')
  assert.deepEqual(await page.evaluate('[$("question").hidden,active()]'),[false,[]])
  await page.run('mail({kind:"answer",from:"w5",to:"w4",text:"East",re:q})')
  assert.deepEqual(await page.evaluate(`[$("question").hidden,{...first(".flight").dataset}]`),
    [true,{from:"w5",to:"w4",kind:"answer",family:"sonnet"}])
})

test("A live rejection restores the referred question next to an unrelated peer question",options,async t => {
  const page = await roster(t)
  await page.run(`
    window.q1={kind:"question",from:"w2",to:"lead",text:"Which map?",referred:true}
    q1.seq=mail(q1,true)
    window.q2=mail({kind:"question",from:"w2",to:"w3",text:"Meters?"},true)
    window.state=()=>first("[data-key=t2] .state").textContent
    window.reply={kind:"answer",from:"lead",to:"w2",text:"West",re:q1.seq}
  `)
  assert.equal(await page.evaluate("state()"),"Waiting · 2 questions")
  assert.match(await page.evaluate('first("[data-key=t2]").ariaLabel'),/Which map\?.*Meters\?/)
  await page.run('reply.seq=mail(reply); mail({...q1,referred:false})')
  assert.deepEqual(await page.evaluate('[state(),$("question").hidden]'),["Waiting · Asked w3",true])
  await page.run('mail({...reply,rejected:["w2"]}); mail(q1)')
  assert.deepEqual(await page.evaluate('[active(),lit()]'),[[],[]])
  assert.deepEqual(await page.evaluate('[state(),first("#question .asked").textContent,first("[data-key=t2]").matches(".needs")]'),
    ["Waiting · 2 questions","Which map?",true])
  await page.run('first("[data-key=t2]").click()')
  assert.doesNotMatch(await page.evaluate('$("card").textContent'),/West/)
  await page.run('mail({...q1,closed:true,referred:false})')
  assert.deepEqual(await page.evaluate('[state(),$("question").hidden]'),["Waiting · Asked w3",true])
})

test("Corrections update bursts, queued messages and broadcast recipients without a replay",options,async t => {
  const page = await roster(t)
  await page.run(`
    window.sendNote={from:"w1",to:"w2",kind:"note",text:"Map"}
    window.numbers=Array.from({length:7},()=>mail(sendNote))
    window.reject=seq=>mail({...sendNote,seq,rejected:["w2"]})
    reject(numbers[0])
    window.queued=mail({...sendNote,from:"w2",to:"w1"})
    note("w3","w2")
  `)
  assert.equal(await page.evaluate('first(".batch").textContent'),"×6")
  await page.run(`
    window.stem=first(".stalk")
    reject(numbers[1])
    mail({...sendNote,seq:queued,from:"w2",to:"w1",rejected:["w1"]})
  `)
  assert.deepEqual(await page.evaluate('[stem===first(".stalk"),first(".batch").textContent]'),[true,"×5"])
  // The note behind the rejected one takes its turn.
  assert.deepEqual(await page.until("active().length > 1","active()"),["w1","w3"])
  await page.run(`
    window.broadcast={from:"lead",to:"*",kind:"note",text:"Units",recipients:["w4","w5","w6"]}
    broadcast.seq=mail(broadcast)
  `)
  assert.ok(await page.evaluate('lit().includes("w5")'))
  await page.run('mail({...broadcast,rejected:["w5"]})')
  assert.deepEqual(await page.evaluate('[active().at(-1),lit().filter(id=>["w4","w5","w6"].includes(id))]'),["lead",["w4","w6"]])
})

})
