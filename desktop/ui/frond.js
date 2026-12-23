import {corner,svg} from "./edges.js"

// Sample the same curves we draw, without asking the browser to measure SVG
// geometry. Leaflets can then follow a moving branch using only cached points.
function stalk(start) {
  let d = "M"+start, length = 0
  const samples = []
  let [x,y] = start
  function sample(u,v) {
    const size = Math.hypot(u-x,v-y)
    if (size) samples.push({x,y,at:length,dx:(u-x)/size,dy:(v-y)/size})
    length += size
    x = u
    y = v
  }
  function line(u,v) {
    d += "L"+[u,v]
    sample(u,v)
  }
  function curve(a,b,c,e,u,v) {
    d += "C"+[a,b,c,e,u,v]
    const left = x, top = y
    for (let i=1;i<=12;i++) {
      const t = i/12, s = 1-t
      sample(s**3*left+3*s*s*t*a+3*s*t*t*c+t**3*u,s**3*top+3*s*s*t*b+3*s*t*t*e+t**3*v)
    }
  }
  function point(distance) {
    const segment = samples.findLast(s => s.at <= distance)
    const {x,y,at,dx,dy} = segment
    return {x:x+(distance-at)*dx,y:y+(distance-at)*dy,dx,dy}
  }
  return {line,curve,finish:() => ({d,start,end:[x,y],length,point})}
}

// The corner is the same quadratic as the underlying branch, expressed
// as a cubic so both kinds of route share a single sampler.
function branch(points) {
  const first = points[0], last = points.at(-1), down = first.depth < last.depth
  const stem = stalk(down ? [first.x,first.y+first.r+1] : [first.x-first.r-1,first.y])
  for (let i=1;i<points.length;i++) {
    const next = points[i], prev = points[i-1]
    const parent = down ? prev : next, child = down ? next : prev
    const {x} = parent, {y} = child, bend = corner(parent,child)
    if (down) {
      stem.line(x,y-bend)
      stem.curve(x,y-bend/3,x+bend/3,y,x+bend,y)
      stem.line(next === last ? child.x-child.r-1 : child.x,y)
    } else {
      stem.line(x+bend,y)
      stem.curve(x+bend/3,y,x,y-bend/3,x,y-bend)
      stem.line(x,next === last ? parent.y+parent.r+1 : parent.y)
    }
  }
  return stem.finish()
}

// Peers meet between their discs. A reply uses the opposite rim. Longer
// paths skirt intervening rows without visiting the common ancestor.
function peerPath(from,to,between) {
  const sign = Math.sign(to.y-from.y) || 1
  const tilt = Math.max(-.5,Math.min(.5,(to.x-from.x)/Math.max(1,Math.abs(to.y-from.y))))
  function port(disc,direction) {
    const ax = Math.min(.76,Math.max(-.76,tilt*direction-.36*sign))
    const r = disc.r+1
    return [disc.x+r*ax,disc.y+sign*direction*r*Math.sqrt(1-ax*ax)]
  }
  const [x,y] = port(from,1), [tx,ty] = port(to,-1)
  const stem = stalk([x,y])
  if (!between.length) {
    const bend = -4*sign
    stem.curve(x+(tx-x)*.22+bend,y+(ty-y)*.32,tx-(tx-x)*.22+bend,y+(ty-y)*.68,tx,ty)
  } else {
    const lane = Math.min(...between.map(s => s.x-s.r-4.5),Math.min(from.x,to.x)-sign*6)
    const close = between.filter(s => s.x-s.r <= lane+10)
    const first = close[0] || between[0], last = close.at(-1) || between.at(-1)
    const top = first.y-sign*10, bottom = last.y+sign*10
    stem.curve(x,y+(top-y)*.26,lane,top-(top-y)*.38,lane,top)
    stem.line(lane,bottom)
    stem.curve(lane,bottom+(ty-bottom)*.38,tx,ty-(ty-bottom)*.26,tx,ty)
  }
  return stem.finish()
}

const degrees = radians => radians*180/Math.PI
const angle = (point,disc) => degrees(Math.atan2(point[0]-disc.x,disc.y-point[1]))
const pose = (point,turn) => "translate("+point+") rotate("+turn+")"
const leaf = "M0 0Q-.6-6.7 6.7-7.2Q7.3-.5 0 0Z"

// A short rim joins the tip to a sprout clear of the status badge.
function sprout(part,from,to,end,peer) {
  const start = angle(end,to)
  let turn = to.y > from.y ? (peer ? -42 : -51) : (peer ? 151 : 222)
  if (to.y < from.y && to.x > from.x) turn = 213
  if (turn-start > 180) turn -= 360
  const at = a => [to.x+to.r*Math.sin(a*Math.PI/180),to.y-to.r*Math.cos(a*Math.PI/180)]
  const side = turn > start ? 1 : -1
  part.lip.setAttribute("d","M"+at(start-9*side)+"A"+[to.r,to.r,0,0,Number(side>0),...at(turn+7*side)])
  part.nest.setAttribute("transform",pose(at(turn),turn))
}

// Invert the vertical component of the sidebar's cubic-bezier(.4,0,.2,1).
// The horizontal component gives the time the stem passes this leaflet.
function arrival(fraction) {
  const t = .5-Math.sin(Math.asin(1-2*fraction)/3)
  return 1.2*t-1.8*t*t+1.6*t*t*t
}

function leaflets(part,path,between) {
  const {length,point} = path
  const count = Math.max(2,Math.min(10,Math.round((length-10)/18)))
  let used = 0
  for (let i=0;i<count && length>16;i++) {
    const pos = 9+Math.max(4,length-25)*i/(count-1)
    const {x,y,dx,dy} = point(pos), size = .81+.21*i/(count-1)
    const free = side => {
      const u = x+size*(7.2*dx-6.7*side*dy), v = y+size*(7.2*dy+6.7*side*dx)
      return !between.some(s => Math.hypot(u-s.x,v-s.y)<s.r+3 ||
        (Math.abs(v-s.y)<14 && u < s.x && u > s.x-s.r-10))
    }
    let side = i%2 ? -1 : 1
    if (!free(side)) side = -side
    if (!free(side)) continue
    let blade = part.blades[used++]
    if (!blade) {
      blade = svg("g")
      blade.append(svg("path",{class:"blade",d:leaf}))
      part.fronds.append(blade)
      part.blades.push(blade)
    }
    blade.setAttribute("transform",pose([x,y],degrees(Math.atan2(dx,-dy)))+" scale("+side*size+" "+size+")")
    blade.style.setProperty("--open",arrival(pos/length))
    blade.style.setProperty("--close",Math.round((1-pos/length)*110)+"ms")
  }
  while (part.blades.length > used) part.blades.pop().remove()
}

export function createFrond() {
  const group = svg("g",{class:"shoot"}), line = svg("path",{class:"stalk",pathLength:1})
  const fronds = svg("g",{class:"fronds"}), source = svg("g",{class:"source"})
  source.append(svg("circle",{class:"seed",r:2.6,cy:-1}))
  const target = svg("g",{class:"target"}), lip = svg("path",{class:"lip"})
  const nest = svg("g"), bud = svg("g",{class:"bud"})
  bud.append(svg("path",{d:leaf,transform:"rotate(-19) scale(1.1)"}),
    svg("path",{d:"M0 0Q-5.7.3-5.8-5.6Q-.2-5.7 0 0Z",transform:"rotate(-13)"}))
  nest.append(bud,svg("path",{class:"curl",d:"M0 0C0-5 0-10 4-10C8.5-10 8.6-3.7 4.9-3.7C2.3-3.7 2-7.1 4.4-7.1"}))
  target.append(lip,nest)
  group.append(line,fronds,source,target)
  return {group,source,line,fronds,lip,nest,blades:[]}
}

export function drawFrond(part,points,peer,between,shared,delay) {
  const from = points[0], to = points.at(-1)
  const path = peer ? peerPath(from,to,between) : branch(points)
  if (part.d === path.d && part.shared === shared && part.delay === delay) return
  Object.assign(part,{d:path.d,shared,delay})
  part.group.classList.toggle("peer",peer)
  part.group.classList.toggle("shared",shared)
  part.group.classList.toggle("relay",delay > 0)
  part.group.style.setProperty("--delay",delay+"ms")
  part.line.setAttribute("d",path.d)
  part.source.setAttribute("transform",pose(path.start,angle(path.start,from)))
  sprout(part,from,to,path.end,peer)
  if (!shared) leaflets(part,path,between)
}
