import {icon, label} from "./marks.js"

const $ = id => document.getElementById(id)
const clamp = (value,min,max) => Math.max(min,Math.min(max,value))
const layoutKey = "fern.layout.v1"

function read(key) {
  try { return JSON.parse(localStorage.getItem(key)) || {} }
  catch { return {} }
}
function write(key,value) {
  try { localStorage.setItem(key,JSON.stringify(value)) }
  catch { /* Keep this session usable without storage. */ }
}

export function branchPreferences(run) {
  const key = "fern.folds.v1."+run
  const saved = read(key)
  const load = name => new Set(Array.isArray(saved[name]) ? saved[name] : [])
  const folded = load("folded"), history = load("history"), extra = load("extra")
  return {folded,history,extra,save() {
    if (run) write(key,{folded:[...folded],history:[...history],extra:[...extra]})
  }}
}

export function columns(width,prefs,{open,wide},drawer = false) {
  const sheet = open && width < 960
  const overlay = drawer && width < 820 && !open
  const rail = !overlay && (wide || sheet || width < 820 || prefs.collapsed)
  const maxSide = Math.min(420,width-360-(open && !sheet ? 360 : 0))
  const ratio = clamp((width-1024)/416,0,1)
  const side = rail ? 52 : clamp(prefs.side || Math.round(280+48*ratio),240,maxSide)
  const maxView = width-side-360
  const view = !open ? 0 : sheet ? wide ? width-52 : Math.round(width*.76) :
    wide ? maxView : clamp(prefs.view || Math.round(360+200*ratio),360,maxView)
  return {side,view,rail,sheet,overlay,maxSide,maxView}
}

export function createLayout({createViewer,invoke,tree,reply,clearReply}) {
  const saved = read(layoutKey)
  const prefs = {collapsed:saved.collapsed === true}
  for (const key of ["side","view"]) if (Number.isFinite(saved[key])) prefs[key] = saved[key]
  const body = document.body, sideButton = $("sidebar-toggle"), viewButton = $("viewer-toggle")
  const mac = /Mac/.test(navigator.platform), mod = mac ? "⌘" : "Ctrl+"
  let drawer = false, state = {open:false,wide:false,offer:false}
  const viewer = createViewer($("viewer"),{invoke,describe:tree.describe,onState(next) {
    state = next
    if (state.open) {
      drawer = false
      tree.close()
    }
    layout()
  }})

  function divider(id,hide,width,min,max) {
    const node = $(id)
    node.hidden = hide
    node.setAttribute("aria-valuenow",width)
    node.setAttribute("aria-valuemin",min)
    node.setAttribute("aria-valuemax",max)
  }
  function layout() {
    const {side,view,rail,overlay,sheet,maxSide,maxView} = columns(innerWidth,prefs,state,drawer)
    body.style.setProperty("--side",(overlay ? 52 : side)+"px")
    body.style.setProperty("--drawer",side+"px")
    body.style.setProperty("--view",(sheet ? 0 : view)+"px")
    body.style.setProperty("--sheet",view+"px")
    body.toggleAttribute("data-rail",rail)
    body.toggleAttribute("data-overlay",overlay)
    body.toggleAttribute("data-sheet",sheet)
    $("outline").hidden = rail
    $("rail").hidden = !rail
    divider("resize-side",rail || overlay,side,240,maxSide)
    divider("resize-view",!state.open || sheet || state.wide,view,360,maxView)
    sideButton.setAttribute("aria-expanded",!rail)
    const sideName = rail ? "Show sidebar" : "Collapse sidebar"
    label(sideButton,sideName,sideName+" ("+mod+"B)")
    viewButton.setAttribute("aria-expanded",state.open)
    const viewName = state.open ? "Close file viewer" : state.offer ? "Open file viewer, a file is waiting" : "Open file viewer"
    viewButton.toggleAttribute("data-offer",!!state.offer && !state.open)
    label(viewButton,viewName,viewName+" ("+mod+"\\)")
  }
  function toggleSide() {
    tree.close()
    const wasRail = $("outline").hidden
    if (state.wide) viewer.wide()
    if (innerWidth < 960 && state.open) viewer.close()
    if (innerWidth < 820) drawer = !drawer
    else {
      prefs.collapsed = !wasRail
      write(layoutKey,prefs)
    }
    layout()
  }
  function resize(event) {
    const control = event.currentTarget
    const side = control.id === "resize-side"
    const prop = side ? "side" : "view"
    const direction = side ? 1 : -1
    const value = name => Number(control.getAttribute("aria-value"+name))
    const initial = value("now")
    function adjust(dx) {
      prefs[prop] = clamp(Math.round(initial+direction*dx),value("min"),value("max"))
      layout()
    }
    if (event.type === "keydown") {
      if (!["ArrowLeft","ArrowRight"].includes(event.key)) return
      event.preventDefault()
      adjust(event.key === "ArrowRight" ? 16 : -16)
    } else if (event.type === "dblclick") {
      delete prefs[prop]
      layout()
    } else {
      control.setPointerCapture(event.pointerId)
      control.classList.add("sizing")
      document.body.classList.add("sizing")
      control.onpointermove = e => adjust(e.clientX-event.clientX)
      control.onlostpointercapture = () => {
        control.onpointermove = null
        control.classList.remove("sizing")
        document.body.classList.remove("sizing")
        write(layoutKey,prefs)
      }
      return
    }
    write(layoutKey,prefs)
  }
  for (const id of ["resize-side","resize-view"]) {
    const node = $(id)
    node.onpointerdown = node.ondblclick = node.onkeydown = resize
  }
  for (const [id,name] of [["sidebar-toggle","leftPanel"],["viewer-toggle","openFile"],["viewer-toggle","closeFile"],["recents","clock"],
    ["sprout","fern"],["rail-leaf","fern"],["close-card","x"]]) $(id).append(icon(name))
  sideButton.onclick = $("rail-show").onclick = toggleSide
  viewButton.onclick = () => viewer.toggle()
  addEventListener("resize",() => {
    if (innerWidth >= 820) drawer = false
    layout()
  })
  document.addEventListener("pointerdown",event => {
    if (drawer && !event.target.closest("#sidebar,#card,dialog")) toggleSide()
  })
  function focusChat() {
    tree.close()
    if (drawer) toggleSide()
    if (state.open && innerWidth < 960) viewer.close()
    $("message").focus()
  }
  document.addEventListener("keydown",event => {
    if (event.defaultPrevented || event.isComposing || document.querySelector("dialog[open],.picker-list") ||
        $("terminal").contains(event.target)) return
    if (event.key === "Escape") {
      if (tree.close(true)) event.preventDefault()
      else if ($("viewer").contains(event.target)) {
        event.preventDefault()
        viewer.close()
      } else if ($("dock").contains(event.target) && clearReply()) event.preventDefault()
      else if (drawer) {
        event.preventDefault()
        toggleSide()
        sideButton.focus()
      }
      return
    }
    if (!(mac ? event.metaKey : event.ctrlKey) || event.altKey) return
    const key = event.key.toLowerCase()
    if (key === "b") toggleSide()
    else if (key === "\\" || event.code === "Backslash") {
      if (event.shiftKey) viewer.wide()
      else viewer.toggle()
    } else if (key === "j" && $("terminal").hidden) reply()
    else return
    event.preventDefault()
  })
  layout()
  return {viewer,focusChat}
}
