import {route} from "./outline.js"
import {svg} from "./edges.js"
import {createFrond,drawFrond} from "./frond.js"

export const travel = 640, rest = 1000, leave = 360
const busy = 3, shown = 4, individual = 5

// Keep the first position of each route. A reply has its own direction and
// a question must stay distinct from a note between the same two agents.
function group(messages) {
  if (messages.length <= individual) return messages
  const groups = new Map()
  for (const message of messages) {
    const {from,to,kind} = message
    const key = JSON.stringify([from,Array.isArray(to) ? to.toSorted() : to,kind])
    if (!groups.has(key)) groups.set(key,{from,to,kind,batch:[]})
    const batch = groups.get(key).batch
    if (message.batch) batch.push(...message.batch)
    else batch.push({seq:message.seq,to})
  }
  return [...groups.values()]
}

// Corrections use the original number. A broadcast can lose a recipient
// while the other messages in the same burst still reach that agent.
function delivered(message, rejections) {
  if (message.batch) {
    message.batch = message.batch.filter(item => delivered(item,rejections))
    if (Array.isArray(message.to)) message.to = [...new Set(message.batch.flatMap(item => item.to))]
    return message.batch.length > 0
  }
  const rejected = rejections.get(message.seq)
  if (!rejected) return true
  if (!Array.isArray(message.to)) return !rejected.includes(message.to)
  message.to = message.to.filter(id => !rejected.includes(id))
  return message.to.length > 0
}

export function createFlights({tree,cache,later,animated}) {
  const layer = svg("svg",{id:"flights","aria-hidden":"true"})
  tree.style.setProperty("--travel",travel+"ms")
  layer.style.setProperty("--leave",leave+"ms")
  tree.append(layer)
  const active = new Set(), leaving = new Set(), traveling = new Set()
  let waiting = [], spots, ordered, agents, top, bottom, serial = 0
  const ends = ({from,to}) => [from,to].flat()

  // Cut out any intervening discs or text. Adjacent agents and direct
  // branches need no mask, even in a broadcast to the entire roster.
  function cover(flight,blocks) {
    if (!blocks.length) {
      flight.mask?.remove()
      flight.mask = null
      flight.art.removeAttribute("mask")
      return
    }
    if (!flight.mask) {
      const id = "flight-"+(++serial)
      flight.mask = svg("mask",{id,maskUnits:"userSpaceOnUse",x:0,y:0,width:"100%",height:"100%"})
      flight.art.setAttribute("mask","url(#"+id+")")
      flight.node.append(flight.mask)
    }
    flight.mask.setAttribute("y",top)
    flight.mask.setAttribute("height",bottom-top)
    flight.mask.replaceChildren(svg("rect",{y:top,width:"100%",height:bottom-top,fill:"white"}),
      ...blocks.map(block => svg("r" in block ? "circle" : "rect",{...block,fill:"black"})))
  }

  function place(flight) {
    const {message,parts,art} = flight
    const trace = route(message,agents,spots)
    const family = message.from === "lead" ? "lead" : agents.get(message.from)?.family || "other"
    if (flight.node.dataset.family !== family) flight.node.dataset.family = family
    flight.ends = trace?.ends || new Set()
    flight.levels = new Map()
    const lead = spots.get("lead"), dy = Math.max(0,top-4)
    const root = {...lead,y:lead.y+dy}
    const at = key => key === "lead" ? root : spots.get(key)
    if (flight.count) {
      const sender = trace && at(trace.ends.values().next().value)
      flight.count.style.display = sender ? "" : "none"
      if (sender) {
        flight.count.setAttribute("x",sender.x+sender.r+5)
        flight.count.setAttribute("y",sender.y-sender.r+3)
      }
    }
    const paths = [], longest = new Map(), blocks = []
    const broadcast = Array.isArray(message.to)
    for (const {keys,peer} of trace?.paths || []) {
      const from = at(keys[0]), to = at(keys.at(-1))
      const level = broadcast ? from.depth : 0
      flight.levels.set(to.key,level)
      // A hidden recipient must not send a branch back up through the sticky root.
      if (from === root && to.y < root.y+root.r || to === root && from.y < root.y+root.r) continue
      if (broadcast && (to.y-to.r > bottom+12 || to.y+to.r < root.y+root.r)) continue
      paths.push({from,to,keys,peer,level})
      if (!peer && (longest.get(from.key)?.y ?? -Infinity) < to.y) longest.set(from.key,to)
    }
    const seen = new Set()
    for (const {from,to,keys,peer,level} of paths) {
      const shared = !peer && longest.get(from.key) !== to
      const between = []
      if (peer || !shared) {
        const step = Math.sign(to.order-from.order)
        for (let i=from.order+step;i!==to.order;i+=step) between.push(ordered[i])
      }
      if (peer && from.x !== to.x) {
        // The shallower endpoint's title can extend under a diagonal path.
        const {text} = from.x < to.x ? from : to
        blocks.push({...text,x:text.x-3,width:text.width+3})
      }
      // Same-column peers already skirt every disc in their lane.
      const obstructed = peer ? from.x !== to.x || between.some(s => s.x < from.x) : keys.length > 2
      if (obstructed) for (const {x,y,r,text} of between) {
        if (text.y+text.height+8 < top || text.y-8 > bottom) continue
        blocks.push({cx:x,cy:y,r:r+1})
        if (peer) blocks.push({...text,x:text.x-3,width:text.width+3})
      }
      let part = parts.get(to.key)
      if (!part) {
        part = createFrond()
        parts.set(to.key,part)
        art.append(part.group)
        // A branch exposed by a scroll or unfold joins the existing animation.
        if (flight.started != null) part.group.style.setProperty("--age",Math.round(performance.now()-flight.started)+"ms")
      }
      seen.add(to.key)
      drawFrond(part,keys.map(at),peer,between,shared,level*160)
    }
    for (const [key,part] of parts) if (!seen.has(key)) {
      part.group.remove()
      parts.delete(key)
    }
    if (dy && !flight.ends.has("lead")) blocks.push({width:"100%",height:lead.bottom+dy})
    cover(flight,blocks)
  }

  let previous = new Map()
  // All recipients belong to the flight, but only visible rows need rings.
  // On scroll a newly visible recipient keeps its original arrival time.
  function light() {
    const next = new Map(), now = performance.now()
    for (const {ends,moving,levels,started} of active) {
      for (const key of ends) {
        if (cache.get(key).outside) continue
        const at = moving && levels.has(key) ? started+travel+160*levels.get(key) : 0
        next.set(key,Math.min(next.get(key) ?? Infinity,at))
      }
    }
    for (const key of new Set([...previous.keys(),...next.keys()])) {
      const at = next.get(key)
      if (previous.get(key) === at) continue
      const {row} = cache.get(key)
      row.classList.toggle("lit",next.has(key))
      row.classList.toggle("receiver",at > now)
      if (at > now) row.style.setProperty("--arrival",Math.ceil(at-now)+"ms")
      else row.style.removeProperty?.("--arrival")
    }
    previous = next
  }

  function dismiss(flight) {
    if (!flight || !active.delete(flight)) return
    flight.land?.()
    flight.end?.()
    traveling.delete(flight)
    leaving.add(flight)
    flight.node.classList.add("leaving")
    light()
    flight.end = later(leave,() => {
      leaving.delete(flight)
      flight.node.remove()
    })
  }

  function launch(message) {
    const node = svg("g",{class:"flight"})
    node.dataset.from = message.from
    node.dataset.to = Array.isArray(message.to) ? "*" : message.to
    node.dataset.kind = message.kind
    for (const earlier of active) {
      const {from,to} = earlier.message
      if (from === message.to && to === message.from) earlier.node.classList.add("answered")
      if (from === message.from) earlier.count?.remove()
      if (from === message.from && to === message.to) earlier.node.classList.add("superseded")
    }
    const art = svg("g")
    node.append(art)
    const flight = {message,node,art,parts:new Map(),moving:animated()}
    if (message.batch?.length > 1) {
      flight.count = svg("text",{class:"batch","text-anchor":"end"})
      flight.count.textContent = "×"+message.batch.length
      art.append(flight.count)
    }
    node.classList.toggle("moving",flight.moving)
    active.add(flight)
    place(flight)
    flight.started = performance.now()
    layer.append(node)
    const duration = travel+160*Math.max(0,...flight.levels.values())
    traveling.add(flight)
    flight.land = later(duration,() => {
      traveling.delete(flight)
      pump()
    })
    flight.end = later(duration+rest,() => dismiss(flight))
    if (active.size > shown) dismiss([...active].find(item => !traveling.has(item)))
    light()
  }

  // Leave the same reading interval for a static question in reduced motion.
  // Unrelated messages can overlap.
  function pump() {
    const taken = new Set([...traveling].flatMap(({message}) => ends(message)))
    waiting = waiting.filter(message => {
      const ready = traveling.size < busy && !ends(message).some(id => taken.has(id))
      for (const id of ends(message)) taken.add(id)
      if (ready) launch(message)
      return !ready
    })
  }

  // Background tabs throttle timers. Discard pending motion so it cannot
  // play on top of newer mail when the window or sidebar reopens.
  function hide() {
    waiting = []
    for (const flight of [...active,...leaving]) {
      flight.land?.()
      flight.end?.()
      flight.node.remove()
      active.delete(flight)
    }
    leaving.clear()
    traveling.clear()
    spots = ordered = null
    light()
  }

  return {
    hide,
    // A row stays until the message at its side has left.
    holds:key => [...active,...leaving].some(flight => flight.ends.has(key)) ||
      waiting.some(message => ends(message).some(id => agents.get(id)?.key === key)),
    send(messages,rejections) {
      if (!spots || document.hidden || document.body.hasAttribute?.("data-rail")) return
      if (rejections?.size) {
        for (const flight of active) {
          const {message,count} = flight
          if (!delivered(message,rejections)) {
            dismiss(flight)
            continue
          }
          if (count) {
            if (message.batch.length > 1) count.textContent = "×"+message.batch.length
            else count.remove()
          }
          if (Array.isArray(message.to)) place(flight)
        }
        light()
        waiting = waiting.filter(m => delivered(m,rejections))
        messages = messages.filter(m => delivered(m,rejections))
      } else if (!messages.length) return
      waiting = group([...waiting,...messages])
      pump()
    },
    place(next, roster, y, height) {
      top = y
      bottom = y+height
      ordered = [...next.values()]
      spots = next
      agents = roster
      for (const flight of [...active,...leaving]) place(flight)
      light()
    },
    scroll(y,height) {
      top = y
      bottom = y+height
      if (spots) for (const flight of [...active,...leaving]) place(flight)
      if (active.size) light()
    },
    reset() {
      hide()
      agents = null
      layer.replaceChildren()
    }
  }
}
