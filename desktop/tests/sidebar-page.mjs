import {readFileSync} from "node:fs"
import {browser,chrome,limits,options} from "./chromium.mjs"
import {modelName} from "../ui/crew.js"

const read = path => readFileSync(new URL(path,import.meta.url),"utf8")
const root = new URL("../ui/",import.meta.url)
const models = JSON.parse(read("../../cli/models.json")).routes.filter(m => m.available !== false)
  .map(model => ({...model,name:modelName(model.id)}))

const handoff = Object.fromEntries(["declined","reply"].map(name => [name,read("../../prompts/handoff-report-"+name+".txt")]))

// The Desktop HTML, styles and modules on the scripted daemon. A test names a situation of it, or
// starts with an empty session and sends rows and events by hand. `before` prepares the daemon.
export function bridge(Daemon,fault,scene,before,limit) {
  const calls = [], events = {}, errors = [], requests = []
  const daemon = new Daemon(scene)
  if (!scene) daemon.workspace = "/project"
  const {run} = daemon
  const $ = id => document.getElementById(id)
  const emit = (type,payload) => events[type]({payload})
  const frame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))
  let seq = 0
  function chat(type,data) {
    if (type === "turn") daemon.begin(data)
    else if (type === "done") daemon.finish(data.status,data)
    else daemon.send({type,...data})
  }
  function row(kind,data) {
    emit("live-row",{[kind]:{run_id:run,...data}})
  }
  function connection(status) {
    emit("live-connection",{run,status})
  }
  function mail(msg,replay = false) {
    emit("live-msg",{run,replay,msg:{seq:++seq,...msg}})
    return seq
  }
  function task(n,data) {
    row("task",{task_id:"t"+n,title:"Task "+n,position:n,state:"queued",role:"coder",
      created_by:"lead",model:"claude-sonnet-5-6",...data})
  }
  function agent(n,data) {
    const agent_id = "w"+n
    row("agent",{agent_id,task_id:"t"+n,role:"coder",model:"claude-sonnet-5-6",...data})
    row("event",{agent_id,kind:"agent_start",seq:++seq})
  }
  function keypress(target,key,mod = false,shiftKey = false) {
    const mac = /Mac/.test(navigator.platform)
    target.dispatchEvent(new KeyboardEvent("keydown",{key,bubbles:true,cancelable:true,
      metaKey:mod && mac,ctrlKey:mod && !mac,shiftKey}))
  }
  function type(text) {
    $("message").value = text
    $("message").oninput()
  }
  function send(text) {
    type(text)
    $("composer").requestSubmit()
    return frame()
  }
  const begin = (prompt = "Add an elevation profile to the trail page") => send(prompt)
  // Waits for what a test expects instead of a time. Held time goes on during the wait.
  const timer = setTimeout, stop = clearTimeout
  async function until(test) {
    for (const end = Date.now()+limit; !test();) {
      if (Date.now() > end) throw new Error("Timed out waiting for "+test)
      await new Promise(resolve => timer(resolve,10))
      advance?.(10)
    }
    return frame()
  }
  // Holds the timers and the clock of the page. `pass` lets their time and that of the animations go
  // by at once, so what a test looks at stays there however long it looks.
  const due = new Map()
  let advance
  function hold() {
    // A whole number, so that adding to it and subtracting again gives the exact time.
    let now = Math.ceil(performance.now()), last = 0
    performance.now = () => now
    window.setTimeout = (act,ms = 0,...args) => {
      due.set("held"+(++last),{at:now+ms,act:() => act(...args)})
      return "held"+last
    }
    window.setInterval = (act,ms) => {
      const id = "held"+(++last), again = () => due.set(id,{at:now+ms,act:() => { again(); act() }})
      again()
      return id
    }
    window.clearTimeout = window.clearInterval = id => due.delete(id) || stop(id)
    function jump(to) {
      if (to > now) for (const animation of document.getAnimations()) animation.currentTime += to-now
      now = to
    }
    advance = ms => {
      const end = now+ms
      for (;;) {
        const [next] = Array.from(due).filter(([,{at}]) => at <= end).sort(([,a],[,b]) => a.at-b.at)
        if (!next) break
        due.delete(next[0])
        jump(next[1].at)
        next[1].act()
      }
      jump(end)
    }
    window.pass = ms => {
      advance(ms)
      return frame()
    }
  }
  before?.(daemon,fault)
  daemon.connect((type,payload) => events[type]?.({payload}))
  window.__TAURI__ = {
    event:{listen:async (name,listener) => { events[name] = listener }},
    core:{invoke:async (name,args) => {
      calls.push({name,args})
      if (name === "chat_info") return {models:window.models,workspace:daemon.workspace,handoff:window.handoff}
      if (name === "view_load") return {kind:"text",path:args.request.path,title:"Test",text:"One line"}
      return daemon.invoke(name,args)
    }}
  }
  addEventListener("error",event => errors.push(event.message))
  addEventListener("unhandledrejection",event => errors.push(String(event.reason?.message ?? event.reason)))
  document.addEventListener("fern-view",event => requests.push(event.detail))
  Object.assign(window,{$,run,events,daemon,fault,calls,errors,requests,frame,chat,row,connection,mail,task,agent,keypress,type,send,begin,until,hold,due})
}

export {chrome,options}
export async function desktop(t,width,height,reduce = true,{scene,stored = {},before} = {}) {
  const html = read("../ui/index.html").replace("<head>",'<head><base href="'+root+'">'+
    '<script>window.models='+JSON.stringify(models)+'\nwindow.handoff='+JSON.stringify(handoff)+'\nwindow.fernPalette='+read("../../cli/assets/palette.json")+
    '\nlocalStorage.clear()\nObject.entries('+JSON.stringify({"fern.appearance.v1":"dark",...stored})+').forEach(([key,value]) => '+
    'localStorage.setItem(key,typeof value === "string" ? value : JSON.stringify(value)))</script><script type="module">'+
    'import {Daemon,fault} from "../tests/session-daemon.js"\n('+bridge.toString()+')(Daemon,fault,'+JSON.stringify(scene)+','+before+','+limits.wait+')</script>')
  const page = await browser(t,chrome,html,width,height,reduce)
  await page.evaluate("until(() => calls.some(({name}) => name === 'session_open') || !$('blocked').hidden)")
  // Keeps everything on the page where it is until `pass`.
  page.hold = async () => {
    await page.send("Animation.enable")
    await page.send("Animation.setPlaybackRate",{playbackRate:0})
    await page.evaluate("hold()")
  }
  page.pass = ms => page.evaluate("pass("+ms+")")
  return page
}
