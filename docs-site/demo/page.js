// Runs inside the demo's own frame, before the interface loads.
import {clock, hush} from "./bridge.js"
import {state, tick, touch} from "./player.js"

const paint = requestAnimationFrame.bind(window)
let playing = false, last = 0
function frame(at) {
  if (!playing) return
  paint(frame)
  // After a stall the story goes on from where it was. It never jumps.
  tick(Math.min(64,Math.max(0,at-last)))
  last = at
  if (!state.over) return
  // A visitor who is still looking at something keeps it. The next play waits.
  if (state.over === "again" || state.idle > (state.kept ? 60000 : 12000)) {
    const {end} = window.fern
    window.fern.end = null
    end?.()
  }
}
for (const type of ["pointerdown","pointermove","keydown","wheel","touchstart"]) addEventListener(type,touch,{capture:true,passive:true})
addEventListener("load",() => hush())

window.fern = {
  state, tick, thaw:() => clock.freeze(false),
  play() {
    if (playing) return
    playing = true
    clock.freeze(false)
    paint(at => {
      last = at
      frame(at)
    })
  },
  pause() {
    playing = false
    clock.freeze(true)
  }
}
