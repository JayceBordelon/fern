export function svg(tag, attributes = {}) {
  const node = document.createElementNS("http://www.w3.org/2000/svg",tag)
  for (const [name,value] of Object.entries(attributes)) node.setAttribute(name,value)
  return node
}

// Leave room for a sprout between the turn and the disc.
export const corner = (parent,child) => Math.max(0,Math.min(10,child.x-child.r-parent.x-4))

// Offset coordinates stay relative to the tree while it scrolls. The root
// sticks at the top, so use its normal flow position for the first segment.
export function createEdges(tree, cache, later) {
  const layer = svg("svg",{id:"edges","aria-hidden":"true"})
  tree.append(layer)
  const paths = new Map()
  function measure(rows) {
    const spots = new Map()
    for (const [order,item] of rows.entries()) {
      const {row,face,copy} = cache.get(item.key)
      const top = item.parent ? row.offsetTop : tree.clientTop+4
      const left = row.offsetLeft+copy.offsetLeft
      spots.set(item.key,{key:item.key,order,top,depth:item.depth,parent:item.parent?.key,
        x:row.offsetLeft+face.offsetLeft+face.offsetWidth/2,
        y:top+face.offsetTop+face.offsetHeight/2,
        r:item.type ? 11 : face.offsetWidth/2,
        text:{x:left,y:top+copy.offsetTop,width:copy.offsetWidth,height:copy.offsetHeight},
        bottom:top+row.offsetHeight})
    }
    return spots
  }
  function draw(rows, spots, ease) {
    const claimed = new Map(), tails = new Map()
    // A branch stays solid past queued tasks when a claimed one follows them.
    for (const item of rows) if (item.parent && item.state !== "queued") {
      const parent = spots.get(item.parent.key), spot = spots.get(item.key)
      claimed.set(parent.key,spot.y-corner(parent,spot))
    }
    for (const [key,path] of paths) if (!spots.has(key)) {
      paths.delete(key)
      if (!ease) path.remove()
      else {
        path.classList.add("leaving")
        later(240,() => path.remove())
      }
    }
    for (const item of rows) {
      if (!item.parent) continue
      const queued = item.state === "queued"
      const parent = spots.get(item.parent.key), {x,y,r} = spots.get(item.key)
      const turn = corner(parent,{x,r}), bend = y-turn
      const solid = claimed.get(parent.key) ?? parent.y
      const start = queued ? Math.min(bend,Math.max(tails.get(parent.key) ?? parent.y,solid)) : parent.y
      const row = cache.get(item.key).row
      if (!paths.has(item.key)) {
        const path = svg("path")
        paths.set(item.key,path)
        layer.append(path)
      }
      const path = paths.get(item.key)
      const d = "M"+parent.x+" "+start+"V"+bend+"Q"+parent.x+" "+y+" "+(parent.x+turn)+" "+y+"H"+(x-r)
      if (path.getAttribute("d") !== d) path.setAttribute("d",d)
      const classes = ["edge",queued && "unclaimed",
        ...["growing","leaving"].filter(name => row.classList.contains(name))].filter(Boolean).join(" ")
      if (path.getAttribute("class") !== classes) {
        path.setAttribute("class",classes)
        path.style.setProperty("--delay",row.style.getPropertyValue?.("--delay") || "0ms")
      }
      if (queued) tails.set(parent.key,bend)
    }
  }
  function reset() {
    paths.clear()
    layer.replaceChildren()
  }
  return {measure,draw,reset}
}
