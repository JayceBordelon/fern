import {existsSync,readFileSync} from "node:fs"
import {browser,findChromium} from "./chromium.mjs"
import {modelName} from "../ui/crew.js"

const read = path => readFileSync(new URL(path,import.meta.url),"utf8")
const root = new URL("../ui/",import.meta.url)
const viewer = new URL("viewer.js",root)
const pane = existsSync(viewer) ? viewer : new URL("pane.mjs",import.meta.url)
const models = JSON.parse(read("../../cli/models.json")).routes.filter(m => m.available !== false)
  .map(model => ({...model,name:modelName(model.id)}))

// Exercise the Desktop HTML, styles and modules with the same messages as
// Tauri. The viewer is a separate suite. This fixture owns only its contract.
function bridge() {
  const run = "r"+"a".repeat(32)
  const calls = [], events = {}, errors = [], requests = []
  const $ = id => document.getElementById(id)
  const emit = (type,payload) => events[type]({payload})
  const frame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))
  let key, seq = 0
  function chat(type,data) {
    emit("chat-event",{key,type,...data})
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
  async function begin(prompt = "Add an elevation profile to the trail page") {
    $("message").value = prompt
    $("message").oninput()
    $("composer").requestSubmit()
    await frame()
    chat("ready",{thread:null,run,items:[]})
    chat("sent",{turn:"first"})
    connection("live")
    return frame()
  }
  window.__TAURI__ = {
    event:{listen:async (name,listener) => { events[name] = listener }},
    core:{invoke:async (name,args) => {
      calls.push({name,args})
      if (name === "chat_info") return {models:window.models,workspace:"/project"}
      if (name === "chat_open") key = args.options.key
      if (name === "local_data") return {}
      if (name === "code_files") return []
      if (name === "view_load") return {kind:"text",path:args.request.path,title:"Test",text:"One line"}
    }}
  }
  addEventListener("error",event => errors.push(event.message))
  addEventListener("unhandledrejection",event => errors.push(String(event.reason)))
  document.addEventListener("fern-view",event => requests.push(event.detail))
  localStorage.setItem("fern.appearance.v1","dark")
  Object.assign(window,{$,run,calls,errors,requests,frame,chat,row,connection,mail,task,agent,keypress,begin})
}

export const chrome = findChromium()
export async function desktop(t,width,height,reduce = true,saved) {
  const html = read("../ui/index.html").replace("<head>",'<head><base href="'+root+'">'+
    '<script type="importmap">'+JSON.stringify({imports:{"./viewer.js":pane.href}})+'</script>'+
    '<script>window.models='+JSON.stringify(models)+'\nwindow.fernPalette='+read("../../cli/assets/palette.json")+
    '\nlocalStorage.clear()\n'+(saved ? 'localStorage.setItem("fern.defaultRoute.v1",'+JSON.stringify(JSON.stringify(saved))+')\n' : "")+
    'void ('+bridge.toString()+')()</script>')
  const page = await browser(t,chrome,html,width,height,reduce)
  await page.evaluate("frame()")
  return page
}
