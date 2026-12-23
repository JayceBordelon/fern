// Measures what a person sees in one state of every control on the page. It runs in the page.
function install() {
  const roles = ["button","option","treeitem","combobox","separator","tab","menuitem","switch","slider","link"]
  const controls = "button,a[href],summary,input:not([type=hidden]),textarea,select,[tabindex]:not([tabindex='-1']),"+
    "label:has(input:is([type=radio],[type=checkbox])),"+roles.map(role => "[role="+role+"]").join()
  // xterm.js draws its own screen.
  const skipped = "[inert],.xterm"
  const canvas = document.createElement("canvas").getContext("2d",{willReadFrequently:true})
  const seen = new Map()
  function rgba(value) {
    if (!seen.has(value)) {
      canvas.clearRect(0,0,1,1)
      canvas.fillStyle = value
      canvas.fillRect(0,0,1,1)
      const [r,g,b,a] = canvas.getImageData(0,0,1,1).data
      seen.set(value,[r,g,b,a/255])
    }
    return seen.get(value)
  }
  const over = (top,under) => [0,1,2].map(i => top[i]*top[3]+under[i]*(1-top[3])).concat(1)
  const light = rgb => rgb.slice(0,3).map(v => (v /= 255) <= .04045 ? v/12.92 : ((v+.055)/1.055)**2.4)
    .reduce((sum,v,i) => sum+v*[.2126,.7152,.0722][i],0)
  function ratio(a,b) {
    const [low,high] = [light(a),light(b)].sort((x,y) => x-y)
    return (high+.05)/(low+.05)
  }
  let grounds = new Map()
  // Every color the element can sit on. A gradient counts with each of its stops, and a
  // group with opacity remembers what shows through it.
  function ground(node) {
    if (!node) return [{under:[255,255,255,1],groups:[]}]
    if (grounds.has(node)) return grounds.get(node)
    const style = getComputedStyle(node), opacity = Number(style.opacity)
    let list = ground(node.parentElement)
    if (opacity < 1) list = list.map(({under,groups}) => ({under,groups:[{opacity,under},...groups]}))
    const layers = [rgba(style.backgroundColor)]
    list = list.map(({under,groups}) => ({under:over(layers[0],under),groups}))
    for (const image of style.backgroundImage.split(/,\s*(?=[a-z-]+gradient\()/).reverse()) {
      if (!image.includes("gradient(")) continue
      const stops = image.match(/(?:rgba?|color|oklab|oklch)\([^()]*\)/g) || []
      list = list.flatMap(({under,groups}) => stops.map(stop => ({under:over(rgba(stop),under),groups})))
    }
    grounds.set(node,list)
    return list
  }
  const through = (color,groups) => groups.reduce((top,{opacity,under}) => over([...top.slice(0,3),opacity],under),color)
  const contrast = (color,list) => Math.min(...list.map(({under,groups}) =>
    ratio(through(over(rgba(color),under),groups),through(under,groups))))
  const visible = node => node.checkVisibility({visibilityProperty:true}) && node.getClientRects().length > 0
  const fine = text => text.replace(/\s+/g," ").trim().slice(0,36)

  function kind(node) {
    const role = node.getAttribute("role")
    if (role === "separator") return "divider"
    if (node.matches("input:not([type=radio],[type=checkbox]),textarea")) return "field"
    if (node.matches("label,input")) return "choice"
    if (node.matches(".fern-link,a")) return "link"
    if (node.matches("button,summary") || roles.includes(role)) return "action"
    return "region"
  }
  function name(node) {
    const own = node.id ? "#"+node.id : node.localName+Array.from(node.classList,c => "."+c).join("")
    const holder = node.parentElement?.closest("[id]")
    return (node.id || !holder ? "" : "#"+holder.id+" ")+own+(node.id ? "" : " “"+
      fine(node.getAttribute("aria-label") || node.textContent || node.placeholder || "")+"”")
  }
  // How the stylesheets draw a control that is chosen, open or on.
  const marked = ".chosen,.shown,.active,.at-line *,:checked,[aria-pressed=true],[aria-selected=true],[aria-expanded=true],"+
    ":is([data-context],[open]) > summary"
  const off = node => node.matches(":disabled,[aria-disabled=true]") || !!node.closest("fieldset:disabled") ||
    !!node.control?.disabled

  let list = [], stage = document
  // The controls a pointer or a keyboard can reach now, found by role and selector alone.
  function mark() {
    for (const node of document.querySelectorAll("[data-probe]")) node.removeAttribute("data-probe")
    // The dialog on top covers its own middle.
    const modal = Array.from(document.querySelectorAll("dialog[open]")).find(node => {
      const {left,top,width,height} = node.getBoundingClientRect()
      return node.contains(document.elementFromPoint(left+width/2,top+height/2))
    })
    stage = modal || document
    list = Array.from(stage.querySelectorAll(controls)).filter(node => visible(node) &&
      !node.matches("select.picker-source") && !node.closest(skipped))
    list.forEach((node,i) => { node.dataset.probe = i })
    return list.map(node => ({name:name(node),kind:kind(node),off:off(node),on:node.matches(marked)}))
  }

  // Colors and lines of one element. A state has to change one of these to be seen.
  function look(node,pseudo) {
    const s = getComputedStyle(node,pseudo)
    if (pseudo && (s.content === "none" || s.content === "normal")) return null
    const edge = side => parseFloat(s["border"+side+"Width"]) ? s["border"+side+"Color"] : ""
    return {color:s.color,background:s.backgroundColor,border:["Top","Right","Bottom","Left"].map(edge).join("|"),
      outline:s.outlineStyle === "none" || !parseFloat(s.outlineWidth) ? "" : s.outlineColor,shadow:s.boxShadow,
      line:s.textDecorationLine === "none" ? "" : s.textDecorationColor+s.textDecorationLine,opacity:s.opacity}
  }
  const inside = node => [node,...node.querySelectorAll("*")].filter(part => part === node ||
    part.closest("[data-probe]") === node || part.closest("[data-probe]")?.parentElement?.closest("label") === node)
  const looks = node => inside(node).flatMap(part => [look(part),look(part,"::before"),look(part,"::after")])

  const required = style => parseFloat(style.fontSize) >= 24 ||
    parseFloat(style.fontSize) >= 18.66 && Number(style.fontWeight) >= 700 ? 3 : 4.5
  function words(node) {
    return Array.from(node.childNodes).some(child => child.nodeType === 3 && child.data.trim())
  }
  function readable(node,quiet) {
    const found = []
    const add = (style,where,what,floor) => {
      const value = contrast(style.color,ground(where))
      const need = quiet ? 3 : floor || required(style)
      if (value < need) found.push({what,value,need,color:style.color})
    }
    if (words(node)) {
      add(getComputedStyle(node),node,"text “"+fine(node.textContent)+"”")
      const chosen = getComputedStyle(node,"::selection")
      const under = ground(node).map(({under}) => ({under:over(rgba(chosen.backgroundColor),under),groups:[]}))
      const value = contrast(chosen.color,under)
      if (value < 4.5) found.push({what:"selected text “"+fine(node.textContent)+"”",value,need:4.5,color:chosen.color})
    }
    for (const pseudo of ["::before","::after"]) {
      const style = getComputedStyle(node,pseudo)
      if (/^"[^"]*[^\s"]/.test(style.content)) add(style,node,"text "+style.content)
    }
    if (node.placeholder && !node.value) add(getComputedStyle(node,"::placeholder"),node,"placeholder")
    if (node.localName === "svg" && !node.closest(".lab,#flights,#edges")) {
      // One readable shape is enough because the rest can be a tint. A fern needs its stem, leaves and bud.
      const shapes = Array.from(node.querySelectorAll("path,circle"),shape => {
        const {stroke,fill} = getComputedStyle(shape)
        return Math.max(...[stroke,fill].filter(color => color !== "none").map(color => contrast(color,ground(node))),0)
      })
      const value = Math[node.querySelector(".bud") ? "min" : "max"](...shapes)
      if (value < 3) found.push({what:"icon",value,need:3})
    }
    return found
  }
  // The line around a control has to stand out from the page. A filled control needs no line.
  function border(node) {
    const style = getComputedStyle(node), page = ground(node.parentElement)
    if (style.borderTopStyle === "none" || !parseFloat(style.borderTopWidth) || !rgba(style.borderTopColor)[3]) return []
    const fill = Math.min(...ground(node).map(({under}) => Math.min(...page.map(p => ratio(under,p.under)))))
    const value = Math.max(fill,contrast(style.borderTopColor,page))
    return value < 3 ? [{what:"border",value,need:3,color:style.borderTopColor}] : []
  }

  // An outline must fit inside everything that scrolls or clips around it. Anything outside
  // of a scroller has to fit the scroller and not what is in it.
  function clipped(node,reach) {
    let box = node.getBoundingClientRect()
    for (let p = node.parentElement; p && p !== document.documentElement; p = p.parentElement) {
      const style = getComputedStyle(p)
      if (style.overflowX === "visible" && style.overflowY === "visible") {
        if (style.position === "fixed") break
        continue
      }
      const edge = p.getBoundingClientRect(), scrolls = /auto|scroll/.test(style.overflowY+style.overflowX)
      const left = edge.left+p.clientLeft-p.scrollLeft, top = edge.top+p.clientTop-p.scrollTop
      const width = scrolls ? p.scrollWidth : p.clientWidth, height = scrolls ? p.scrollHeight : p.clientHeight
      const cut = {left:left-(box.left-reach),top:top-(box.top-reach),
        right:box.right+reach-left-width,bottom:box.bottom+reach-top-height}
      const [side,by] = Object.entries(cut).sort((a,b) => b[1]-a[1])[0]
      if (by > .6) return side+" cut by "+by.toFixed(1)+"px in "+name(p).replace(/ “.*/,"")
      if (p.localName === "dialog" || style.position === "fixed") break
      if (scrolls) [box,reach] = [edge,0]
    }
    return ""
  }

  function box(node) {
    const {x,y,width,height} = node.getBoundingClientRect()
    return [x,y,width,height]
  }
  let first, plain = []
  // Read every control in the state that is forced now.
  function snap() {
    grounds = new Map()
    const all = list.map(node => {
      const quiet = off(node), parts = inside(node).filter(visible), style = getComputedStyle(node)
      const outline = look(node).outline
      return {looks:looks(node),box:box(node),cursor:style.cursor,
        problems:[...parts.flatMap(part => readable(part,quiet)),...quiet || node.matches("[type=radio],[type=checkbox]") ? [] : border(node)],
        outline:outline && {value:contrast(outline,parseFloat(style.outlineOffset) < 0 ? ground(node) : ground(node.parentElement)),
          clipped:clipped(node,Math.max(0,parseFloat(style.outlineWidth)+parseFloat(style.outlineOffset)))}}
    })
    const parts = Array.from(document.querySelectorAll("body *")).filter(visible)
    const result = {all,stage:new Map(parts.map(node => [node,box(node)]))}
    first ||= result
    return result
  }
  const same = (a,b) => JSON.stringify(a) === JSON.stringify(b)
  const report = (rule,i,what,value) => ({rule,name:name(list[i]),what,value:value && Number(value.toFixed(2))})

  function low(rule,snapshot) {
    return snapshot.all.flatMap(({problems},i) => problems.map(({what,value}) => report(rule,i,what,value)))
  }
  function moved(snapshot) {
    const found = []
    for (const [node,at] of snapshot.stage) {
      const before = first.stage.get(node)
      if (!before || before.every((v,i) => Math.abs(v-at[i]) < .5)) continue
      const owner = node.closest("[data-probe]")
      found.push({rule:"layout",name:name(owner || node),what:"moved "+before.map(Math.round)+" to "+at.map(Math.round)})
    }
    return found.slice(0,4)
  }

  const faint = now => now.all.flatMap(({outline},i) => outline && !off(list[i]) && outline.value < 3 ?
    [report("focus",i,"outline too faint",outline.value)] : [])

  const states = {
    normal(now) {
      const found = low("contrast",now)
      now.all.forEach(({cursor,box:[,,width,height]},i) => {
        const node = list[i], what = kind(node), size = Math.round(width)+" by "+Math.round(height)
        if (what === "action" || what === "choice") {
          const wanted = off(node) ? /default|not-allowed/ : /pointer|zoom/
          if (!wanted.test(cursor) && !(what === "choice" && off(node))) found.push(report("cursor",i,cursor))
        }
        // A link in a sentence and a line of code are as tall as their text. A divider has
        // arrow keys and a double click as well. A choice is as large as its label.
        const small = width < 23.5 || height < 23.5
        const inline = what === "link" && getComputedStyle(node).display.startsWith("inline") || node.closest("[data-line]")
        if (small && !inline && !["divider","region"].includes(what) && !(node.matches("input") && node.closest("label,.task")))
          found.push(report("target",i,size))
        if (node.tabIndex > 0) found.push(report("order",i,"tabindex "+node.tabIndex))
      })
      return found
    },
    hover(now) {
      const found = [...low("contrast",now),...moved(now)]
      now.all.forEach(({looks:next},i) => {
        const node = list[i], what = kind(node), changed = !same(next,first.all[i].looks)
        if (off(node)) {
          if (changed) found.push(report("disabled hover",i,"changes"))
        } else if (["action","link","choice"].includes(what) && !changed && !node.matches("label input")) {
          // A list moves its highlight with the pointer instead, and its button is lit while it is open.
          const before = looks(node)
          node.onpointermove?.()
          if (same(before,looks(node)) && !node.matches(".active,#commands [aria-selected=true],[role=combobox][aria-expanded=true]")) found.push(report("hover",i,"no change"))
        }
      })
      return found
    },
    pressed(now,hover) {
      const found = [...low("contrast",now),...moved(now)]
      now.all.forEach(({looks:next},i) => {
        const node = list[i]
        if (["action","link","choice"].includes(kind(node)) && !node.matches("label input") && same(next,hover.all[i].looks) !== off(node))
          found.push(report("pressed",i,off(node) ? "disabled changes" : "same as hover"))
      })
      return found
    },
    focus(now) {
      plain = []
      const found = [...low("contrast",now),...moved(now)]
      now.all.forEach(({outline},i) => {
        const node = list[i]
        if (off(node) || node.matches("label")) return
        if (node.tabIndex < 0 && !node.matches("[role=treeitem],[role=button]")) return
        if (outline?.value >= 3) {
          if (outline.clipped) found.push(report("focus",i,outline.clipped))
          return
        }
        plain.push(i)
      })
      return found
    },
    // A pointer can rest on the control that has the focus.
    both(now) { return [...low("contrast",now),...faint(now)] },
    // Without its own outline, something close by has to show the real focus.
    reach() {
      const active = document.activeElement
      const found = plain.flatMap(i => {
        const node = list[i]
        const near = [node,...node.querySelectorAll("*"),node.nextElementSibling,node.parentElement,node.closest("form")].filter(Boolean)
        const parts = () => near.flatMap(part => [null,"::before"].map(pseudo => [part,look(part,pseudo)])).filter(([,l]) => l)
        document.activeElement?.blur()
        const before = parts()
        node.focus({preventScroll:true})
        grounds = new Map()
        const best = Math.max(0,...parts().flatMap(([part,l],j) => ["border","outline","background"]
          .filter(key => l[key] && l[key] !== before[j]?.[1][key])
          .map(key => contrast(l[key].split("|").find(Boolean) || "transparent",ground(part.parentElement)))))
        return best < 3 ? [report("focus",i,"not visible",best)] : []
      })
      document.activeElement?.blur()
      active?.focus({preventScroll:true})
      return found
    }
  }

  window.probe = {
    mark() {
      first = null
      return mark()
    },
    // Text outside the controls has no states, so one reading is enough.
    page() {
      grounds = new Map()
      return Array.from(stage.querySelectorAll("*")).filter(node => visible(node) && document.body.contains(node) && !node.closest("[data-probe],.sr,script,style") &&
        !node.closest(skipped) && getComputedStyle(node).clipPath === "none").flatMap(node => readable(node,!!node.closest("fieldset:disabled"))
        .map(({what,value}) => ({rule:"static",name:name(node).replace(/ “.*/,""),what,value:Number(value.toFixed(2))})))
    },
    read(state) {
      if (state === "reach") return states.reach()
      const now = snap()
      if (state === "hover") window.hovered = now
      return states[state](now,window.hovered)
    },
    // How a change of state would ease for a person who allows motion. Nothing may ease for one who does not.
    motion(reduced) {
      return list.flatMap((node,i) => inside(node).flatMap((part,j) => {
        const at = look => look.all[i].looks.slice(j*3,j*3+3)
        if (same(at(first),at(window.hovered))) return []
        const {transitionProperty,transitionDuration} = getComputedStyle(part)
        const times = transitionDuration.split(", ").map(parseFloat)
        return transitionProperty.split(", ").flatMap((property,k) => {
          const time = times[k%times.length]*1000
          return !time || !reduced && /color|^(?:opacity|transform)$/.test(property) && time >= 80 && time <= 200 ? [] :
            [report("motion",i,property+" "+time+"ms"+(reduced ? " with reduced motion" : ""))]
        })
      }))
    }
  }
}
export const probe = "("+install+")()"
