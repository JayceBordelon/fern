import assert from "node:assert/strict"
import {describe,test} from "node:test"
import {chrome,desktop} from "./sidebar-page.mjs"

const options = {skip:chrome ? false : "Set CHROME_BIN to run Chromium",timeout:30000}
const widths = [266,280,304,328,420]

// Two siblings, one with a branch below it, then more siblings and a queue.
async function crew(t,{width = 1440,height = 900,reduce = false} = {}) {
  const page = await desktop(t,width,height,reduce)
  await page.evaluate("begin()")
  await page.evaluate(`(async()=>{
    connection("connecting")
    for (const [n,parent] of [[1],[2],[3,"t2"],[4,"t3"],[5],[6]]) {
      agent(n,{model:["claude-sonnet-5-6","gpt-6.3-astra","gemini-4-neon"][n%3]})
      task(n,{state:"in_progress",claimed_by:"w"+n,parent_task_id:parent,title:"A task with a fairly long title "+n})
    }
    connection("live")
    await frame()
  })()`)
  page.count = selector => page.evaluate("document.querySelectorAll("+JSON.stringify(selector)+").length")
  page.side = async side => {
    await page.evaluate('document.body.style.setProperty("--side","'+side+'px"),frame().then(frame)')
    assert.equal(await page.evaluate('$("sidebar").offsetWidth'),side)
  }
  page.calm = () => page.until('!document.querySelector("#tree :is(.flight,.node.growing,.leaving,[inert])")')
  return page
}

// Walk each peer frond. The visible stem has to stay clear of
// every disc and every line of text, and end beside the receiver's disc.
function peers() {
  const issues = [], lines = []
  const origin = $("tree").getBoundingClientRect()
  const box = node => {
    const {left,top,right,bottom} = node.getBoundingClientRect()
    return {left:left-origin.left,top:top-origin.top,right:right-origin.left,bottom:bottom-origin.top}
  }
  const texts = [...document.querySelectorAll("#tree .copy > * > *, #tree .copy > .rollup, #tree .toggle")].filter(n => n.offsetWidth).map(box)
  const discs = [...document.querySelectorAll("#tree .node:not(.secondary) .face, #tree .badge.on")].map(n => {
    const {left,top,right,bottom} = box(n)
    return {x:(left+right)/2,y:(top+bottom)/2,r:(right-left)/2}
  })
  for (const flight of document.querySelectorAll(".flight")) {
    const line = flight.querySelector(".peer .stalk"), d = line.getAttribute("d")
    if (!d.includes("C")) issues.push("missing bend "+d)
    const blocks = [...flight.querySelectorAll("mask [fill=black]")].map(n => Object.fromEntries([...n.attributes].map(a => [a.name,+a.value])))
    const length = line.getTotalLength()
    let seen = 0
    for (let at = 0; at <= length; at++) {
      const {x,y} = line.getPointAtLength(at)
      if (blocks.some(b => b.r ? Math.hypot(x-b.cx,y-b.cy) < b.r : x > b.x && x < b.x+b.width && y > b.y && y < b.y+b.height)) continue
      seen++
      if (discs.some(c => Math.hypot(x-c.x,y-c.y) < c.r+.9) || texts.some(b => x > b.left-1 && x < b.right+1 && y > b.top && y < b.bottom))
        issues.push("crosses at "+[x,y].map(Math.round)+" "+flight.dataset.from+" to "+flight.dataset.to)
    }
    const {x,y} = line.getPointAtLength(length)
    const nearest = Math.min(...discs.map(c => Math.abs(Math.hypot(x-c.x,y-c.y)-c.r-1)))
    if (nearest > .1) issues.push("stem misses its disc by "+nearest)
    if (seen < 12) issues.push("too little of the line shows "+seen)
    const start = line.getPointAtLength(0)
    lines.push({from:flight.dataset.from,x:start.x,up:start.y > y})
  }
  return {issues,lines}
}

// Most of the time here is spent waiting for real animations.
describe("Sidebar motion",{concurrency:4},() => {

test("Peer messages grow directly between workers, clear of discs and text at every width",options,async t => {
  const page = await crew(t,{reduce:true})
  // Advance the reading interval between static messages without 100 real waits.
  await page.evaluate(`window.timer = setTimeout
    window.setTimeout = (fn,ms,...args) => timer(fn,ms === 640 ? 0 : ms,...args)
    true`)
  for (const side of widths) {
    await page.side(side)
    for (const [from,to] of [["w1","w2"],["w5","w6"],["w1","w5"],["w1","w6"],["w2","w6"],["w4","w5"],["w3","w5"],["w1","w3"],["w4","w6"],["w1","w4"]]) {
      await page.evaluate(`mail({from:"${from}",to:"${to}",kind:"note",text:"One"}),mail({from:"${to}",to:"${from}",kind:"note",text:"Two"})`)
      await page.until('document.querySelectorAll(".flight").length > 1')
      const {issues,lines} = await page.evaluate("("+peers+")()")
      const pair = lines.slice(-2)
      assert.deepEqual(issues,[],side+" "+from+" "+to)
      assert.deepEqual(pair.map(line => [line.from,line.up]),[[from,false],[to,true]])
      assert.notEqual(pair[0].x,pair[1].x,"each direction leaves from a distinct point")
      await page.evaluate('document.querySelectorAll(".flight").forEach(node => node.remove())')
    }
  }
  await page.evaluate('document.querySelector("[data-key=t2] .toggle").click(),mail({from:"w1",to:"w4",kind:"note",text:"Folded"}),frame()')
  const folded = await page.evaluate("("+peers+")()")
  assert.deepEqual(folded.issues,[])
  assert.deepEqual(await page.evaluate("errors"),[])
})

test("Row glides and delivery do not read layout on animation frames",options,async t => {
  const page = await crew(t)
  const reads = await page.evaluate(`(async()=>{
    mail({from:"w5",to:"w6",kind:"note",text:"Look up"})
    await frame()
    document.querySelector("[data-key=t2] .toggle").click()
    await frame()
    await frame()
    const counts = {}
    for (const key of ["offsetTop","offsetLeft","offsetWidth","offsetHeight"]) {
      const get = Object.getOwnPropertyDescriptor(HTMLElement.prototype,key).get
      Object.defineProperty(HTMLElement.prototype,key,{get(){
        if (this.closest("#tree")) counts[key] = (counts[key] || 0)+1
        return get.call(this)
      }})
    }
    const stem = document.querySelector(".stalk")
    const start = stem.getAttribute("d")
    for (let i=0;i<5;i++) await frame()
    return {counts,moved:start !== stem.getAttribute("d")}
  })()`)
  assert.deepEqual(reads,{counts:{},moved:true})
  assert.deepEqual(await page.evaluate("errors"),[])
})

test("The rim and sprout both wait for their own stem to land",options,async t => {
  const page = await crew(t)
  const times = await page.evaluate(`(async()=>{
    mail({from:"lead",to:"*",recipients:["w2","w3","w4"],kind:"note",text:"Look here"})
    await frame()
    return [...document.querySelectorAll(".shoot")].map(shoot => {
      const line = shoot.querySelector(".stalk"), target = shoot.querySelector(".target")
      const stem = line.getAnimations()[0], end = stem.effect.getComputedTiming().endTime
      const sample = time => {
        for (const part of shoot.getAnimations({subtree:true})) {
          part.pause()
          part.currentTime = time
        }
        return [+getComputedStyle(target).opacity,+getComputedStyle(target.querySelector(".bud")).opacity]
      }
      return [end,sample(end-1),sample(end),sample(end+200)]
    })
  })()`)
  assert.deepEqual(times,[640,800,960].map(end => [end,[0,0],[0,0],[1,1]]))
  assert.deepEqual(await page.evaluate("errors"),[])
})

test("Even on a long branch no leaflet opens in empty space ahead of the stem",options,async t => {
  const page = await crew(t)
  const distances = await page.evaluate(`(async()=>{
    mail({from:"lead",to:"w6",kind:"note",text:"Down the branch"})
    await frame()
    const line = document.querySelector(".stalk"), growth = line.getAnimations()[0]
    growth.pause()
    return [...document.querySelectorAll(".blade")].map(leaf => {
      const {e:x,f:y} = leaf.parentNode.transform.baseVal.getItem(0).matrix
      growth.currentTime = leaf.getAnimations()[0].effect.getTiming().delay
      const drawn = (1-parseFloat(getComputedStyle(line).strokeDashoffset))*line.getTotalLength()
      let nearest = Infinity
      for (let i=0;i<=drawn;i++) {
        const point = line.getPointAtLength(i)
        nearest = Math.min(nearest,Math.hypot(point.x-x,point.y-y))
      }
      return nearest
    })
  })()`)
  assert.ok(distances.length >= 8)
  assert.ok(distances.every(n => n < 1),distances.join(" "))
})

test("A question and its reply both travel, and an update between them restarts neither",options,async t => {
  const page = await crew(t)
  await page.evaluate(`window.q=mail({from:"w5",to:"w6",kind:"question",text:"Units?"}),mail({from:"w6",to:"w5",kind:"answer",re:q,text:"Meters"}),frame()`)
  assert.deepEqual(await page.evaluate('[...document.querySelectorAll(".flight")].map(n => n.dataset.from)'),["w5"])
  await page.evaluate('window.stem=document.querySelector(".stalk"),task(9,{state:"in_progress",claimed_by:"w9",parent_task_id:"t1"}),frame()')
  assert.ok(await page.evaluate('stem.isConnected && stem.getAnimations()[0].playState === "running"'))
  // The new task brings its own message from the Orchestrator.
  const pair = '[...document.querySelectorAll(".flight.moving")].map(n => n.dataset.from).filter(id => id !== "lead")'
  assert.deepEqual(await page.until(pair+".length > 1",pair),["w5","w6"])
  // The answered frond first yields to the reply, then fades out.
  const levels = await page.evaluate(`new Promise(done => {
    const node = document.querySelector(".flight"), seen = []
    const look = () => {
      if (!node.isConnected) return done(seen)
      if (node.matches(".leaving")) seen.push(+getComputedStyle(node).opacity)
      requestAnimationFrame(look)
    }
    look()
  })`)
  assert.ok(levels.length > 5 && levels.at(-1) < .2 && levels.some(level => level > .1 && level < .35),levels.join(" "))
  await page.calm()
  assert.equal(await page.count(".lit"),0)
  assert.deepEqual(await page.evaluate("errors"),[])
})

test("Discs, lines, toggles and text share whole pixels and one right edge at every width",options,async t => {
  const page = await crew(t,{reduce:true})
  await page.evaluate('task(7,{position:1.5}),task(8,{position:9}),row("agent",{agent_id:"w1",task_id:"t1",effort:"high"}),frame()')
  for (const side of widths) {
    await page.side(side)
    const found = await page.evaluate(`(()=>{
      const box = n => n.getBoundingClientRect(), center = n => box(n).top+box(n).height/2
      const rows = [...document.querySelectorAll(".node[data-state]")]
      const whole = [...document.querySelectorAll(".face,.toggle,.copy")].flatMap(n => [box(n).left,box(n).top])
      return {
        fractions:whole.filter(value => value%1),
        paths:[...document.querySelectorAll(".edge")].flatMap(n => n.getAttribute("d").match(/[\\d.]+/g).map(Number)).filter(value => value%1),
        toggles:rows.filter(n => n.querySelector(".toggle") && n.dataset.key !== "lead").map(n => center(n.querySelector(".toggle"))-center(n.querySelector(".row1"))),
        right:[...new Set(rows.filter(n => !n.querySelector(".toggle")).map(n => box(n.querySelector("code")).right))],
        counts:box($("all-done")).right,
        gaps:rows.filter(n => n.getAttribute("aria-level") > 1).map(n => {
          const parent = document.querySelector("#tree [data-key="+({t3:"t2",t4:"t3"}[n.dataset.key] || "lead")+"] .face")
          return box(n.querySelector(".face")).left-(box(parent).left+box(parent).width/2+1)
        })
      }
    })()`)
    assert.deepEqual(found.fractions,[],side+" fractions")
    assert.deepEqual(found.paths,[],side+" lines")
    assert.ok(found.toggles.every(value => value === 0),side+" toggles "+found.toggles)
    assert.deepEqual(found.right,[found.counts],side+" right edge")
    assert.ok(found.gaps.every(gap => gap >= 8),side+" discs stay off the branch "+found.gaps)
  }
  // The trunk stays solid past a queued task and is dashed only after the last claimed one.
  const trunk = key => page.evaluate(`(()=>{
    const paths = [...document.querySelectorAll(".edge")], i = [...document.querySelectorAll(".node[role=treeitem]:not([data-key=lead])")].findIndex(n => n.dataset.key === "${key}")
    const y = document.querySelector("[data-key=${key}]").offsetTop
    return {queued:document.querySelector("[data-key=${key}]").dataset.state === "queued",
      solid:paths.some(p => !p.matches(".unclaimed") && p.getPointAtLength(0).y < y && p.getPointAtLength(p.getTotalLength()).y > y+90)}
  })()`)
  assert.deepEqual(await trunk("t7"),{queued:true,solid:true})
  assert.deepEqual(await trunk("t8"),{queued:true,solid:false})
  assert.deepEqual(await page.evaluate("errors"),[])
})

test("Discs keep their place through every state and rings ease in and out",options,async t => {
  const page = await crew(t)
  await page.evaluate('task(7,{model:"claude-sonnet-5-6"}),frame()')
  await page.calm()
  const logo = () => page.evaluate('(({left,top,width}) => [left,top,width])(document.querySelector("[data-key=t7] .lab").getBoundingClientRect())')
  const spot = await logo()
  const steps = ['task(7,{state:"in_progress",claimed_by:"w7"})','agent(7)','row("worker_state",{agent_id:"w7",state:"waiting",reason:"CI"})',
    'task(7,{state:"failed",claimed_by:"w7",reason:"Stopped early"})','task(7,{state:"queued"})']
  for (const step of steps) {
    await page.evaluate(step+",frame()")
    assert.deepEqual(await logo(),spot,step)
  }
  const arc = '+getComputedStyle(document.querySelector("[data-key=t6] .face"),"::after").opacity'
  assert.ok(await page.evaluate('row("worker_state",{agent_id:"w6",state:"waiting",reason:"CI"}),frame().then(() => '+arc+')') > 0,"the arc fades")
  await page.until(arc+" === 0")
  assert.deepEqual(await page.evaluate("errors"),[])
})

test("Reconnect history and reduced motion draw without movement",options,async t => {
  const page = await crew(t)
  await page.evaluate(`(async()=>{
    connection("connecting")
    mail({from:"w5",to:"w6",kind:"note",text:"Earlier"},true)
    task(7),task(5,{state:"done",claimed_by:"w5"})
    connection("live")
    await frame()
  })()`)
  assert.deepEqual(await page.evaluate('[...document.querySelectorAll("#sidebar :is(.flight,.growing,.changed,.leaving,[inert])")].map(n => n.getAttribute("class")+" "+n.dataset.key)'),[])
  assert.equal(await page.count("[data-key=history-lead]"),1)
  await page.send("Emulation.setEmulatedMedia",{features:[{name:"prefers-reduced-motion",value:"reduce"}]})
  await page.evaluate('mail({from:"w1",to:"w2",kind:"note",text:"Still"}),task(8),document.querySelector("[data-key=t2] .toggle").click(),frame()')
  assert.equal(await page.count(".flight .target"),1)
  assert.equal(await page.count("#tree :is(.moving,[inert])"),0)
  assert.deepEqual(await page.evaluate("document.getAnimations().filter(a => $('sidebar').contains(a.effect.target)).map(a => (a.animationName || a.transitionProperty)+' '+a.effect.target.className)"),[])
  assert.deepEqual(await page.evaluate("errors"),[])
})

test("Finished rows settle with a resting pointer or focus on another row",options,async t => {
  const page = await crew(t)
  await page.evaluate('document.querySelector("[data-key=t1]").focus()')
  const {x,y} = await page.evaluate('document.querySelector("[data-key=t6]").getBoundingClientRect().toJSON()')
  await page.evaluate('$("tree").addEventListener("pointermove",() => { window.moved = performance.now() })')
  await page.send("Input.dispatchMouseEvent",{type:"mouseMoved",x:x+40,y:y+20})
  await page.evaluate('task(5,{state:"done",claimed_by:"w5",result:"Passed"}),frame()')
  const held = await page.until('!document.querySelector("[data-key=t5]")',"performance.now()-moved")
  assert.ok(held >= 2500,"the row left "+held+" ms after the pointer moved")
  assert.equal(await page.count("[data-key=history-lead]"),1)
  assert.equal(await page.evaluate("document.activeElement.dataset.key"),"t1")
  assert.deepEqual(await page.evaluate("errors"),[])
})

})
