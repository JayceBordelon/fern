import assert from "node:assert/strict"
import {readFileSync} from "node:fs"
import {test} from "node:test"
import {browser, findChromium} from "./chromium.mjs"

async function setup(theme) {
  const $ = selector => document.querySelector(selector)
  const handlers = {}, run = "r" + "a".repeat(32)
  const files = [
    {author:"lead",files:{"README.md":"M","package.json":"M"}},
    {author:"w2",files:{"src/retry.ts":"M","src/timers.ts":"A","tests/retry.test.ts":"?"}},
    {author:"w3",files:{"src/client.ts":"M","src/legacy.ts":"D"}},
    {author:"w4",files:{"assets/worker.png":"?"}}
  ]
  const patch = [
    "@@ -8,8 +8,12 @@",
    " export function delay(attempt: number) {",
    "-  return 1000 * attempt",
    "+  const base = 250",
    "+  const limit = 8000",
    "+  return Math.min(base * 2 ** attempt, limit)",
    " }",
    " ",
    " export function retryable(status: number) {",
    "-  return status >= 500",
    "+  if (status === 429) return true",
    "+  // Retry transient server errors.",
    "+  return status >= 500 && status < 600",
    " }",
    " ",
    "@@ -31,4 +35,7 @@ async function request(url: string, attempt = 0) {",
    "   const response = await fetch(url)",
    "-  if (!response.ok) throw new Error(\"Request failed\")",
    "+  if (attempt < 3 && retryable(response.status)) {",
    "+    await sleep(delay(attempt))",
    "+    return request(url, attempt + 1)",
    "+  }",
    "   return response.json()",
    " }"
  ].join("\n")
  const source = [
    'import { sleep } from "./timers"', "", "export const maxRetries = 3", "",
    "// Wait longer after each failed attempt.", "// Keep the delay below eight seconds.", "",
    ...patch.split("\n").slice(1,15).filter(line=>line[0]!=="-").map(line=>line.slice(1)),
    "export function retryAfter(header: string) {", "  const n = Number(header)",
    "  if (Number.isFinite(n)) {", "    return Math.max(0, n * 1000)", "  }",
    "  return Math.max(0, Date.parse(header) - Date.now())", "}", "",
    "function isTimeout(error: Error) {", '  return error.name === "TimeoutError"', "}", "",
    "export async function request(",
    "  url: string, attempt = 0", ") {",
    ...patch.split("\n").slice(16).filter(line=>line[0]!=="-").map(line=>line.slice(1)),
    "", "export function loadRoutes() {", '  return request("/api/routes")', "}", "",
    "export function loadProfile() {", '  return request("/api/profile")', "}"
  ]
  let latest = patch
  window.__TAURI__ = {
    event:{listen:async(name,fn)=>{handlers[name]=fn}},
    core:{invoke:async (command, args) => {
      if (command === "follow") return
      if (command === "code_files") return files.filter(r=>!args.author||args.author===r.author)
      if (command !== "code_preview") throw Error(command)
      if (args.path.endsWith(".png")) throw "Binary file."
      if (args.side === "base") return "old\n".repeat(50)
      if (args.side === "file") return source.join("\n")
      return latest
    }}
  }
  document.documentElement.dataset.appearance = theme
  $("#welcome").hidden = true
  $("#subject").textContent = "Retry failed requests"
  $("#model").append(new Option("Opus","claude-opus-5-6"))
  const {Timeline} = await import("./timeline.js")
  await import("./app.js")
  document.dispatchEvent(new CustomEvent("fern-scope",{detail:{attach:run}}))
  await new Promise(resolve=>setTimeout(resolve,0))
  const emit = (name,payload) => handlers[name]({payload})
  const row = payload=>emit("live-row",payload)
  let seq = 0
  const change = ()=>row({file:{run_id:run,agent_id:"w2",kind:"change",path:"src/retry.ts",seq:++seq}})
  const finish = (id,replay=false)=>{
    row({event:{run_id:run,agent_id:id,kind:"agent_end",seq:++seq,ok:true}})
    emit("live-msg",{run,replay,msg:{seq:++seq,kind:"done",from:id,to:"lead",status:"idle",text:"Checks passed for "+id}})
  }
  for (const [agent_id,model,specialist] of [
    ["w2","gpt-6.3-astra","implementer"],["w3","claude-sonnet-5-5","reviewer"],["w4","gemini-4-neon","tester"]
  ]) {
    const agent = {run_id:run,agent_id,model,specialist}
    row({agent})
    row({event:{...agent,kind:"agent_start",seq:++seq}})
  }
  row({milestone:{run_id:run,agent_id:"w2",done:2,total:3,label:"Adding retries"}})
  row({speech:{run_id:run,agent_id:"w3",text:"Checking status codes"}})
  finish("w4",true)
  change()
  emit("live-connection",{run,status:"live"})
  const timeline = new Timeline({})
  timeline.put({role:"user",text:"Retry requests after a rate limit or a server error.",id:"q"})
  timeline.state("turn")
  timeline.begin("Retry","Opus 5.6","High")
  timeline.put({role:"activity",text:"Edit",target:"src/retry.ts",status:"completed",id:1})
  timeline.finish("completed")
  timeline.state("")
  const check = (ok, message)=>{if(!ok) throw new Error(message)}
  const visible = selector=>{
    const node = $(selector)
    const box = node?.getBoundingClientRect()
    check(box && box.width>0 && box.height>0 && box.left>=0 && box.right<=innerWidth &&
      box.top>=0 && box.bottom<=innerHeight,selector+" outside viewport")
  }
  const wait = async selector=>{
    const end = performance.now()+3000
    while (!$(selector) && performance.now()<end) await new Promise(requestAnimationFrame)
    check($(selector),"Missing "+selector)
  }
  const pointer = control=>control.dispatchEvent(new PointerEvent("pointerdown",{bubbles:true,pointerType:"mouse"}))
  const tab = control=>control.dispatchEvent(new KeyboardEvent("keydown",{key:"Tab",bubbles:true}))
  const click = selector=>{
    const control = $(selector)
    pointer(control)
    control.click()
  }
  function ring(selector, part) {
    const control = $(selector), target = part ? control.querySelector(part) : control
    tab(control)
    control.focus({preventScroll:true})
    const style = getComputedStyle(target)
    check(style.outlineStyle==="solid" && style.outlineWidth==="1px" && style.outlineOffset==="-1px",
      "Missing tight keyboard ring on "+selector)
    pointer(control)
    check(style.outlineStyle==="none","Pointer left a keyboard ring on "+selector)
    tab(control)
    check(style.outlineStyle==="solid","Keyboard ring did not return on "+selector)
    control.blur()
  }
  window.fixture = {check, visible, wait, click, $, ring, finish, ask:()=>{
    emit("live-msg",{run,replay:false,msg:{seq:++seq,kind:"question",from:"w2",to:"lead",text:"Retry after 429?"}})
  }, change:()=>{
    latest = patch.replace("250","300")
    source[8] = "  const base = 300"
    change()
  }}
}

async function agents() {
  const {check, visible, wait, $} = fixture
  await wait('[data-id="w2"] .crew-hit')
  visible('[data-id="w3"] .crew-messages')
  check(!$('.crew-node[data-id="w4"]'),"Replay put a finished worker on stage")
  check($(".crew-lead").innerText.includes("Orchestrator"),"Missing Orchestrator")
}

async function inspect() {
  const {check, visible, wait, click, $, ring} = fixture
  ring("#agents-view")
  ring("#code-view")
  ring('[data-id="w2"] .crew-messages')
  const messages=$('[data-id="w2"] .crew-messages')
  messages.focus()
  messages.click()
  check(document.activeElement===$(".crew-card"),"Keyboard activation left focus outside the card")
  let stopped=false
  const stop=()=>{stopped=true}
  document.addEventListener("keydown",stop)
  const escape=new KeyboardEvent("keydown",{key:"Escape",bubbles:true,cancelable:true})
  document.activeElement.dispatchEvent(escape)
  document.removeEventListener("keydown",stop)
  check(escape.defaultPrevented && !stopped && $(".crew-card").hidden,"Escape also stopped the chat")
  check(document.activeElement===messages,"Escape lost the opener")
  click('[data-id="w2"] .crew-messages')
  visible(".crew-card")
  check($('[data-id="w2"] .crew-messages').ariaExpanded==="true","Messages not expanded")
  click(".crew-close")
  check(document.activeElement===$('[data-id="w2"] .crew-messages'),"Messages lost focus")
  click('[data-id="w2"] .crew-hit')
  await wait("#code .source-hunk")
  check(document.querySelectorAll(".file-group").length===1,"Worker filter")
  check($(".file-author").textContent.startsWith("w2"),"Wrong worker")
  check($(".files-head").scrollWidth===$(".files-head").clientWidth,"Filter overflow")
  visible(".all-files")
  ring(".all-files")
  click(".all-files")
  await wait('[data-file="lead/README.md"]')
  check($(".file-author").firstChild.textContent==="Orchestrator","Orchestrator label")
  check($(".author-model").scrollWidth===$(".author-model").clientWidth,"Clipped model")
  for(const selector of ["#code","#run-views",".code-sidebar",".source-scroll","#composer",".source-head"]) visible(selector)
  check($(".source-scroll").clientHeight>190,"Diff is too short")
  check($("#code").scrollWidth===$("#code").clientWidth,"Code overflows")
  check($(".code-files").scrollWidth===$(".code-files").clientWidth,"List overflows")
  check($(".source-body .tok-keyword"),"Syntax missing")
  const gutter = sign=>getComputedStyle($('[data-sign="'+sign+'"] .line-numbers')).backgroundColor
  check(gutter("+")!==gutter("-"),"Gutters match")
  ring('[aria-current="true"]')
  ring(".source-scroll")
  ring('#code [data-sign="-"]',".line-numbers")
  check(!$(".fresh"),"Replay marked as new")
}

async function interact() {
  const {check, visible, wait, click, $} = fixture
  fixture.finish("w3")
  $('#code [data-sign="-"]').focus()
  fixture.change()
  await wait("#code .fresh")
  check($("#code .fresh").textContent.includes("300"),"Wrong hunk")
  if (matchMedia("(prefers-reduced-motion: reduce)").matches)
    check(!$(".fresh").getAnimations({subtree:true}).length,"Reduced motion")
  check(!$("#code").getAnimations({subtree:true}).some(a=>a.effect.getTiming().iterations===Infinity),"Idle motion")
  const removed = $('#code [data-sign="-"]')
  check(document.activeElement===removed,"Lost focused line after save")
  check(getComputedStyle(removed).outlineStyle==="none","Wide line focus")
  check(getComputedStyle(removed.querySelector(".line-numbers")).outlineStyle==="solid","Missing gutter focus")
  removed.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true}))
  await wait("#code .at-line")
  check($(".source-stats").textContent==="Original · 9","Original line")
  fixture.ring(".source-back")
  click(".source-back")
  await wait("#code .source-hunk")
  check(document.activeElement===$('#code [data-sign="-"]'),"Lost line on return")
  click('#code [data-line="37"][data-side="file"]')
  await wait("#code .at-line")
  visible("#code .at-line .new-number")
  visible("#code .at-line .source-text")
  const box = $(".source-scroll").getBoundingClientRect(), line = $(".at-line").getBoundingClientRect()
  check(line.top>=box.top && line.bottom<=box.bottom,"Source line outside scroll region")
  check($("#code .at-line .new-number").textContent==="37","Source line")
  check($("#code .at-line .tok-keyword"),"Source highlighting")
  check($("#code .at-line").textContent.includes("await sleep"),"Source contents")
}

async function timeline() {
  const {check, visible, wait, click, $} = fixture
  click(".source-back")
  await wait("#code .source-hunk")
  click('[data-file="w4/assets/worker.png"]')
  await wait('.source-scroll .code-notice')
  check($(".source-scroll .code-notice").textContent==="Binary file.","Binary notice")
  const toggle=flags=>document.body.dispatchEvent(new KeyboardEvent("keydown",{
    key:"`",ctrlKey:true,bubbles:true,...flags
  }))
  toggle({key:"c",ctrlKey:false})
  check(!$("#code").hidden,"Plain c switched views")
  for(const flags of [{repeat:true},{isComposing:true},{shiftKey:true}]){
    toggle(flags)
    check(!$("#code").hidden,"Repeated or modified shortcut switched views")
  }
  const dialog=document.createElement("dialog")
  document.body.append(dialog)
  dialog.showModal()
  toggle()
  check(!$("#code").hidden,"Dialog let the shortcut through")
  dialog.remove()
  $("#terminal").hidden=false
  toggle()
  check(!$("#code").hidden,"Terminal let the shortcut through")
  $("#terminal").hidden=true
  toggle()
  visible("#transcript")
  check(!$('.crew-node[data-id="w3"]'),"Worker finished in Code but stayed on stage")
  click(".crew-lead .crew-hit")
  const finished = [...document.querySelectorAll(".crew-finished button")]
  check(finished.length===2 && finished[0].innerText.includes("w3") && finished[1].innerText.includes("w4"),
    "Missing finished workers after switching views")
  click(".crew-finished button")
  check($(".crew-quote").textContent==="Checks passed for w3","Missing final reply")
  click(".crew-close")
  click(".tools > summary")
  await wait(".edit-diff .source-hunk")
  check($(".edit-diff .tok-keyword"),"Timeline highlighting")
  check(!/\blead\b/i.test($(".edit-diff").innerText),"Exposed wire name")
  check(!$("#messages").textContent.includes("NaN"),"Invalid elapsed time")
  $(".edit-diff").scrollIntoView({block:"center"})
  visible(".edit-diff .source-scroll")
}

async function question() {
  const {visible,wait,click,check,$} = fixture
  const message = $("#message")
  message.focus()
  message.dispatchEvent(new KeyboardEvent("keydown",{key:"c",bubbles:true}))
  check($("#code").hidden,"Typing switched the view")
  message.dispatchEvent(new KeyboardEvent("keydown",{key:"`",ctrlKey:true,bubbles:true}))
  check(!$("#code").hidden && document.activeElement===message,"Shortcut lost composer focus")
  fixture.ask()
  await wait(".crew-ask:not([hidden])")
  visible(".crew-ask button")
  click(".crew-ask button")
  visible(".crew-reply textarea")
  check(document.activeElement===$(".crew-reply textarea"),"Reply focus")
}

const chrome = findChromium(), ui = new URL("../ui/",import.meta.url)
const skip = chrome ? false : "No Chromium found. Set CHROME_BIN to run layout tests."
for (const [width,height] of [[580,480],[1160,800]]) for (const theme of ["dark","light"]) {
  test("Code view at "+width+" by "+height+" in "+theme,{skip,timeout:20000},async t=>{
    const page = readFileSync(new URL("index.html",ui),"utf8")
      .replace("<head>",'<head><base href="'+ui.href+'">')
      .replace(/<script[^>]*><\/script>/g,"")
      .replace("</body>",`<script>window.fernPalette=${readFileSync(new URL("../../cli/assets/palette.json",ui),"utf8")}</script>
        <script type="module">window.ready = (${setup})("${theme}")</script></body>`)
    const {evaluate, shot} = await browser(t,chrome,page,width,height,theme==="light")
    const size = width+"x"+height+"-"+theme
    await evaluate("window.ready")
    assert.deepEqual(await evaluate("[innerWidth,innerHeight]"),[width,height])
    await evaluate("("+agents+")()")
    await shot("agents-"+size)
    await evaluate("("+inspect+")()")
    await shot("code-"+size)
    await evaluate("("+interact+")()")
    if(width===580) await shot("source-"+size)
    await evaluate("("+timeline+")()")
    if(width===1160) await shot("edit-"+size)
    await evaluate('fixture.ring(".edit-diff [data-line]",".line-numbers")')
    await evaluate("("+question+")()")
  })
}
