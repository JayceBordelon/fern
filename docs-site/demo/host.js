// Puts the live demo over the still picture on the home page.
import page from "fern:page"

const mount = document.querySelector(".window"), button = document.querySelector(".pause")
const still = matchMedia("(prefers-reduced-motion: reduce)")
let view, seen = true, wanted = !still.matches, ended = false

function fit() {
  if (!view) return
  const {clientWidth:w, clientHeight:h} = mount
  // The app keeps its real size where there is room. It shrinks a little to keep its columns.
  const wide = Math.max(w,w < 640 ? 390 : w < 760 ? 820 : w < 900 ? 960 : 1080), scale = w/wide
  for (const {style} of mount.querySelectorAll("iframe")) {
    Object.assign(style,{width:wide+"px",height:h/scale+"px",transform:scale === 1 ? "" : "scale("+scale+")"})
  }
}
const demo = frame => frame?.contentWindow?.fern
function update() {
  const live = wanted && seen && !document.hidden
  for (const frame of mount.querySelectorAll("iframe")) demo(frame)?.[live ? "play" : "pause"]()
  button.dataset.state = wanted ? "playing" : "paused"
  button.setAttribute("aria-label",wanted ? "Pause the demo" : "Play the demo")
}
// Every play starts in a fresh frame, so nothing of the last one stays in memory or on screen.
function load() {
  const last = view
  ended = false
  view = document.createElement("iframe")
  view.title = "Live demo of Fern Desktop"
  view.srcdoc = page
  view.style.opacity = 0
  // A listener that stayed would hold the last frame, and that one the frame before it.
  view.addEventListener("load",() => {
    demo(view).end = still.matches ? rest : load
    update()
    view.animate([{opacity:0},{opacity:1}],{duration:still.matches ? 0 : 400,easing:"ease-in-out"}).onfinish = () => {
      view.style.opacity = 1
      // Someone who got here by keyboard keeps their place on the page.
      if (last && document.activeElement === last) view.focus()
      last?.remove()
    }
  },{once:true})
  mount.append(view)
  fit()
}
// Without motion the demo plays once and stays on its last frame.
function rest() {
  wanted = false
  ended = true
  update()
}

button.hidden = false
button.onclick = () => {
  wanted = !wanted
  if (wanted && (!view || ended)) load()
  update()
}
document.addEventListener("visibilitychange",update)
new IntersectionObserver(([entry]) => {
  seen = entry.isIntersecting
  update()
}).observe(mount)
new ResizeObserver(fit).observe(mount)
update()
if (wanted) {
  if (document.readyState === "complete") load()
  else addEventListener("load",() => wanted && load())
}
