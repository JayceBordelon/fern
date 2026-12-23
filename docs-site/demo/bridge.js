// What the interface needs from its computer: a clock, a store and the Tauri bridge.
// The interface keeps its own code. It cannot tell this page from the app.
const native = {
  set:setTimeout.bind(window), clear:clearTimeout.bind(window), every:setInterval.bind(window),
  focus:HTMLElement.prototype.focus, attribute:Element.prototype.setAttribute
}

// One clock for every timer, so a pause stops the story and the interface together.
// `skew` lets a long command take minutes for the interface and a second for the visitor.
const timers = new Map(), born = Date.now()
let now = 0, skew = 0, rush = null, frozen = false, last = 1e6, held = []

function schedule(fn, ms, every) {
  const id = ++last, wait = Math.max(0,Number(ms) || 0)
  // A visitor can still use the interface during a pause. What that starts runs in real time.
  if (frozen) timers.set(id,{native:every ? native.every(fn,wait) : native.set(() => {
    timers.delete(id)
    fn()
  },wait)})
  else timers.set(id,{at:now+wait,every:every && Math.max(4,wait),fn})
  return id
}
window.setTimeout = (fn, ms, ...args) => schedule(() => fn(...args),ms,false)
window.setInterval = (fn, ms, ...args) => schedule(() => fn(...args),ms,true)
window.clearTimeout = window.clearInterval = id => {
  const timer = timers.get(id)
  if (timer?.native) native.clear(timer.native)
  timers.delete(id)
}
performance.now = () => now+skew
Date.now = () => Math.round(born+now+skew)

export const clock = {
  // Time as the visitor feels it, without what `pass` adds.
  get now() { return now },
  // Timers run in order of their time, as they would without a page around them.
  advance(ms) {
    const end = now+ms
    for (;;) {
      let due
      for (const [id, timer] of timers) {
        if (timer.fn && timer.at <= end && (!due || timer.at < due.timer.at)) due = {id,timer}
      }
      if (!due) break
      move(due.timer.at)
      if (due.timer.every) due.timer.at += due.timer.every
      else timers.delete(due.id)
      due.timer.fn()
    }
    move(end)
  },
  // Let `ms` pass for the interface while the visitor waits for `real`.
  pass(ms, real) {
    rush = {left:real,rate:ms/real}
  },
  // The interface tells by its own clock whether a scroll follows a turn of the wheel.
  land() {
    if (rush) skew += rush.left*rush.rate
    rush = null
  },
  freeze(value) {
    if (value === frozen) return
    frozen = value
    if (value) {
      held = document.getAnimations().filter(animation => animation.playState === "running")
      for (const animation of held) animation.pause()
    } else {
      for (const animation of held) if (animation.playState === "paused") animation.play()
      held = []
    }
  }
}
function move(to) {
  const ms = Math.max(0,to-now)
  now = Math.max(now,to)
  if (!rush) return
  const part = Math.min(ms,rush.left)
  skew += part*rush.rate
  rush.left -= part
  if (!rush.left) rush = null
}

// The visitor's own storage stays untouched, and every play starts clean.
const memory = new Map()
Object.defineProperty(window,"localStorage",{value:{
  getItem:name => memory.get(name) ?? null,
  setItem:(name, value) => void memory.set(name,String(value)),
  removeItem:name => void memory.delete(name),
  clear:() => memory.clear()
}})

// The app may move focus by itself in its own window. Here that would pull a reader out of
// the page and open a keyboard on phones, so it waits until the visitor is inside the demo.
HTMLElement.prototype.focus = function(options) {
  if (document.hasFocus()) native.focus.call(this,options)
}

// The page has its own short description. A screen reader would drown in live updates.
const live = /^(log|status|alert|timer)$/
Element.prototype.setAttribute = function(name, value) {
  if (name === "aria-live" || name === "role" && live.test(value)) native.attribute.call(this,"aria-live","off")
  if (name !== "aria-live") native.attribute.call(this,name,value)
}
export function hush() {
  for (const node of document.querySelectorAll("[aria-live],[role=log],[role=status],[role=alert],[role=timer]")) {
    native.attribute.call(node,"aria-live","off")
  }
}

const listeners = {}
export const emit = (name, payload) => listeners[name]?.({payload})
export function serve(calls) {
  window.__TAURI__ = {
    event:{listen:async (name, fn) => {
      listeners[name] = fn
      return () => delete listeners[name]
    }},
    core:{invoke:async (name, args = {}) => calls[name]?.(args) ?? null}
  }
}
