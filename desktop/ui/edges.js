import {route} from "./outline.js"

function svg(tag, name, d) {
  const node = document.createElementNS("http://www.w3.org/2000/svg",tag)
  if (name) node.setAttribute("class",name)
  if (d) node.setAttribute("d",d)
  return node
}

// Offset coordinates stay relative to the tree while it scrolls. The root
// sticks at the top, so use its normal flow position for the first segment.
export function edges(tree, cache) {
  const layer = svg("svg")
  layer.id = "edges"
  layer.setAttribute("aria-hidden","true")
  tree.append(layer)
  let previous, flight, shape
  return function draw(rows, agents, message, animate) {
    if (!tree.offsetWidth) return
    const centers = new Map(), tails = new Map()
    const paths = []
    for (const item of rows) {
      const {row,face} = cache.get(item.key)
      const x = row.offsetLeft + face.offsetLeft + face.offsetWidth/2
      const y = (item.parent ? row.offsetTop : tree.clientTop + 4) + face.offsetTop + face.offsetHeight/2
      const r = face.offsetWidth/2
      centers.set(item.key,{x,y,r})
      if (!item.parent) continue
      const p = centers.get(item.parent.key)
      const start = tails.get(item.parent.key) ?? p.y
      const turn = Math.max(0,Math.min(13,x-r-p.x))
      const d = "M"+p.x+" "+start+" V"+(y-turn)+" Q"+p.x+" "+y+" "+(p.x+turn)+" "+y+" H"+(x-r)
      paths.push([item.state === "queued" ? "edge unclaimed" : "edge", d])
      tails.set(item.parent.key,y-turn)
    }
    const next = JSON.stringify([paths,rows.map(row => row.key)])
    if (shape !== next) {
      layer.replaceChildren(...paths.map(([name,d]) => svg("path",name,d)))
      shape = next
    } else if (message === previous && !animate) return
    previous = message
    flight?.remove()
    const trace = message && route(message,agents,centers)
    for (const row of rows) cache.get(row.key).row.classList.toggle("lit",!!trace?.ends.has(row.key))
    if (!trace) return
    flight = svg("g","flight")
    flight.dataset.from = message.from
    flight.dataset.to = Array.isArray(message.to) ? "*" : message.to
    flight.dataset.kind = message.kind
    flight.dataset.family = message.from === "lead" ? "lead" : agents.get(message.from).family
    for (const {keys,peer} of trace.paths) {
      const points = keys.map(key => centers.get(key))
      const first = points[0], last = points.at(-1), parent = points.at(-2)
      let d = "M"+first.x+" "+first.y
      let direction = 1
      for (const [i,p] of points.entries()) {
        if (!i) continue
        const prev = points[i-1], child = points[i+1]
        if (prev.y < p.y) {
          d += " V"+(p.y-direction*12)+" Q"+prev.x+" "+p.y+" "+p.x+" "+p.y
          direction = 1
        } else if (child && child.y > p.y) {
          // Cross the sibling fork without travelling to the parent's disc.
          direction = Math.sign(child.y-prev.y)
          d += " Q"+p.x+" "+prev.y+" "+p.x+" "+(prev.y+direction*12)
        } else {
          d += " Q"+p.x+" "+prev.y+" "+p.x+" "+(prev.y-12)+" V"+p.y
        }
      }
      const up = parent.y > last.y
      const x = up ? last.x : parent.x
      const y = last.y + (up ? 1 : -1)*(keys.at(-1) === "lead" ? 38 : last.r+10)
      const arrow = peer && last.x > parent.x
        ? "M"+(last.x-last.r-11)+" "+(last.y-4)+" l7 4 -7 4Z"
        : "M"+(x-4)+" "+y+(up ? " l4 -7 4 7Z" : " l4 7 4 -7Z")
      flight.append(svg("path",peer ? "route peer" : "route",d),svg("path","route-head",arrow))
      if (animate) {
        const pulse = svg("path","travel",d)
        pulse.setAttribute("pathLength","1")
        flight.append(pulse)
      }
    }
    layer.append(flight)
  }
}
