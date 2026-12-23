import {outline, branches, busy, closed} from "./outline.js"
import {createEdges} from "./edges.js"
import {createFlights} from "./flights.js"
import {element, icon, label, lab, mark, leafToggle, person} from "./marks.js"
import {createDetails} from "./details.js"
import {score} from "./rubric.js"
import {branchPreferences} from "./layout.js"

const $ = id => document.getElementById(id)
const span = (name,text) => element("span",name,text)
const summary = list => list.filter(Boolean).join(" · ")

// The badge stays in place and eases in and out. Its last sign fades with it.
function sign(badge, item, nested) {
  const kind = item.userQuestion || nested.some(row => row.userQuestion) ? "ask" :
    item.state === "failed" || item.grade?.tone === "fail" || nested.some(row => row.state === "failed") ? "bad" :
    item.grade?.tone === "return" ? "returned" :
    item.state === "reported" ? "grading" :
    !closed(item) ? "" : item.state === "done" ? "ok" : "stopped"
  badge.classList.toggle("on",!!kind)
  if (!kind || badge.dataset.kind === kind) return
  badge.dataset.kind = kind
  const glyph = {ok:"check",stopped:"x",grading:"clock"}[kind]
  badge.replaceChildren(glyph ? icon(glyph) : kind === "ask" ? "?" : "!")
}

const gradeSummary = row => row.grade?.showScore && summary([row.status !== row.grade.label && row.grade.label,
  row.grade.words,row.grade.note,row.grade.attempt])

// The row and its disc survive state changes, retitles and temporary folds.
function update(entry, item) {
  const {row,face,copy,toggle,badge} = entry
  const {key,title,role,model,via,state,id,status,extra,folded} = item
  if (entry.depth !== item.depth) {
    entry.depth = item.depth
    row.style.setProperty("--depth",Math.min(4,item.depth))
    row.setAttribute("aria-level",item.depth+1)
  }
  if (item.type) {
    row.dataset.type = item.type
    row.classList.add("secondary")
    row.setAttribute("aria-expanded",item.expanded)
    face.replaceChildren(icon(item.type === "more" ? "curled" : item.recheck ? "clock" : item.done ? "check" : "x"))
    copy.textContent = title
    label(row,(item.expanded ? "Hide " : "Show ")+summary([title,item.recheck]))
    return
  }
  const nested = folded ? item.nested : []
  const rollup = nested.length ? nested.length+(nested.length === 1 ? " task" : " tasks")+
    " · "+nested.filter(busy).length+" working" : ""
  const progress = state !== "queued" && state !== "reported" && !closed(item) && !folded && state !== "failed" && item.progress
  const branch = !!item.children.length
  const description = summary([title,id,key === "lead" ? null : role,model,via && "via Antigravity",
    item.sub && "Claude subagent",item.inherited && "Inherited",status,gradeSummary(item),extra,progress,item.step,item.say,
    item.questionText,item.result && item.result !== extra && item.result,rollup,nested.some(t => t.userQuestion) && "Question",
    nested.some(t => t.state === "failed") && "Failed task"])
  const signature = [description,item.family,state,branch,!!item.userQuestion].join("|")
  if (entry.signature === signature) return
  entry.signature = signature
  sign(badge,item,nested)
  row.dataset.id = item.agent || ""
  row.dataset.state = state
  row.dataset.family = item.family
  row.classList.toggle("needs",!!item.userQuestion)
  label(row,description)
  if (entry.family !== item.family) {
    const logo = mark(item.family)
    logo.classList.toggle("swap",!!entry.family)
    entry.family = item.family
    face.replaceChildren(logo,badge)
  }
  const first = span("row1")
  first.append(span("ell",title))
  if (id) first.append(element("code","",id))
  const second = span("row2")
  if (key !== "lead") second.append(span("role",role)," · ")
  second.append(span("model",model))
  if (via) {
    const hint = element("abbr","","AGY")
    hint.title = "via Antigravity"
    second.append(hint)
  }
  copy.replaceChildren(first,second)
  if (key === "lead") second.append(" · ",span("state",status))
  else if (!item.grade || state !== "reported" && state !== "done") {
    const third = span("row3")
    const words = span("words")
    words.append(span("state",status))
    if (extra) words.append(" · "+extra)
    third.append(words)
    if (progress) third.append(span("progress",progress))
    copy.append(third)
  }
  if (item.grade?.showScore) copy.append(score(item.grade))
  if (rollup) copy.append(span("rollup",rollup))
  if (branch) {
    row.setAttribute("aria-expanded",!folded)
    toggle.setAttribute("aria-expanded",!folded)
    toggle.replaceChildren(icon(folded ? "curled" : "frond"))
    label(toggle,(folded ? "Expand " : "Collapse ")+title)
    if (!toggle.parentNode) row.append(toggle)
  } else {
    row.removeAttribute("aria-expanded")
    toggle.remove()
  }
}

function models({all,running}) {
  const mount = $("models")
  mount.hidden = !all.length
  const groups = new Map(), versions = new Map()
  for (const {model,family} of running) {
    const maker = lab(family), name = model.split(" ")[0]
    versions.set(model,(versions.get(model) || 0)+1)
    if (!groups.has(maker)) groups.set(maker,new Map())
    const group = groups.get(maker)
    if (!group.has(name)) group.set(name,{count:0,family})
    group.get(name).count++
  }
  mount.classList.toggle("dense",versions.size > 4)
  mount.replaceChildren()
  for (const group of groups.values()) {
    const maker = span("maker")
    for (const [name,{count,family}] of group) {
      const chip = span("")
      chip.dataset.family = family
      if (!maker.children.length) chip.append(mark(family))
      chip.append(name,element("b","","×"+count))
      maker.append(chip)
    }
    mount.append(maker)
  }
  if (!running.length) mount.textContent = all.find(row => row.state === "queued")?.extra || "No running agents"
  label(mount,summary(["Running Fern agents",...Array.from(versions,([name,n]) => name+" × "+n)]))
}

export function createTree({reply,changes,worktree}) {
  const tree = $("tree"), scroll = $("tree-scroll"), jump = $("offscreen")
  const motion = matchMedia("(prefers-reduced-motion: reduce)")
  const cache = new Map(), hold = new Map(), timers = new Set(), announced = new Set()
  const edges = createEdges(tree,cache,later)
  const flights = createFlights({tree,cache,later,animated:() => !motion.matches})
  const details = createDetails({cache,focus,changes,worktree})
  let run, prefs, data, rows = [], current = "lead", question, glide, pointed = 0
  let geometry, scrollTop = 0, height = 0, heading
  function later(ms,fn) {
    const timer = setTimeout(() => {
      timers.delete(timer)
      fn()
    },ms)
    timers.add(timer)
    return () => {
      clearTimeout(timer)
      timers.delete(timer)
    }
  }
  function reset(next) {
    for (const timer of timers) clearTimeout(timer)
    timers.clear()
    hold.clear()
    announced.clear()
    details.reset()
    flights.reset()
    edges.reset()
    geometry = heading = glide = null
    for (const {row} of cache.values()) row.remove()
    cache.clear()
    data = question = null
    rows = []
    run = next
    prefs = branchPreferences(run)
    scroll.scrollTop = 0
    current = "lead"
  }
  function transient(row,name,duration) {
    row.classList.add(name)
    later(duration,() => row.classList.remove(name))
  }
  // Never move a different target under the pointer or keyboard. A pointer at
  // rest or focus on another row must not keep finished tasks around.
  function locked(row) {
    const over = tree.querySelector(".node:hover")
    const near = over && row && over.offsetTop >= row.offsetTop && performance.now()-pointed < 2500
    return near || details.open() || flights.holds(row?.dataset.key) || !!row?.contains(document.activeElement)
  }
  function settle(item) {
    const key = item.key
    hold.set(key,item)
    const active = () => hold.get(key) === item && data.nodes.has(key) && closed(data.nodes.get(key))
    function release() {
      if (!active()) return
      const row = cache.get(key)?.row
      if (locked(row)) return later(250,release)
      if (!motion.matches) {
        row?.classList.add("leaving")
        measure()
      }
      later(motion.matches ? 0 : 240,() => {
        if (!active() || locked(row)) {
          row?.classList.remove("leaving")
          measure()
          return release()
        }
        hold.delete(key)
        paint()
      })
    }
    later(1200,release)
  }
  function header() {
    const {all,count,slots,queued,paused,finished,done} = data
    const signature = [count,slots,queued,paused,finished,done,question?.key,question?.role,question?.id,
      prefs.history.size,prefs.folded.size,all.length,all.some(t => t.children.length),
      ...data.running.map(t => t.family+"/"+t.model)].join("|")
    if (heading === signature) return
    heading = signature
    $("agent-count").textContent = count || ""
    $("agent-count").title = "Assigned agents, including Claude subagents"
    $("running").textContent = slots+" running"
    $("running").classList.toggle("zero",!slots)
    $("queued").textContent = queued+" queued"
    $("queued").classList.toggle("zero",!queued)
    $("paused").hidden = !paused
    $("paused").textContent = paused ? "Paused · "+paused : ""
    const button = $("all-done")
    button.disabled = !finished
    button.replaceChildren(icon("check"),done+" done")
    button.setAttribute("aria-expanded",!!prefs.history.size)
    label(button,(prefs.history.size ? "Hide" : "Show")+" finished tasks · "+done+" done")
    const fold = $("fold")
    fold.hidden = !all.some(t => t.children.length)
    fold.replaceChildren(icon(prefs.folded.size ? "unfold" : "fold"))
    label(fold,prefs.folded.size ? "Expand branches" : "Collapse branches")
    models(data)
    $("rail-count").textContent = count
    label($("rail-show"),"Show "+count+" agents")
    $("rail-reply").hidden = !question
    if (question) {
      $("rail-reply").replaceChildren(element("b","","?"),question.id)
      label($("rail-reply"),"Reply in chat to the question from "+question.role+" "+question.id)
    }
  }
  function entry(item) {
    if (!cache.has(item.key)) {
      const row = element("div","node"), face = span("face"), copy = span("copy"), badge = element("b","badge")
      const toggle = element("button","toggle")
      toggle.tabIndex = -1
      face.setAttribute("aria-hidden","true")
      row.setAttribute("role","treeitem")
      row.dataset.key = item.key
      row.append(face,copy)
      if (item.type) row.append(leafToggle())
      cache.set(item.key,{row,face,copy,toggle,badge})
    }
    return cache.get(item.key)
  }
  // Read layout in one batch after structural changes. During a glide only
  // the row transforms change, so the SVG can follow the cached coordinates.
  function measure(ease,places,fresh = []) {
    if (!data) return
    if (tree.offsetWidth) {
      geometry = edges.measure(rows)
      scrollTop = scroll.scrollTop
      height = scroll.clientHeight
      rings()
      if (places) slide(places)
      // New rows appear in order, once the rows below have made room.
      for (const [i,row] of fresh.entries()) {
        const delay = (glide ? 140 : 0)+Math.min(i*40,200)
        row.style.setProperty("--delay",delay+"ms")
        transient(row,"growing",260+delay)
      }
      draw(ease)
    } else {
      geometry = null
      flights.hide()
    }
    offscreen()
    details.place()
  }
  // Keep one row of overscan. A large broadcast should only animate rings
  // that the user can see, including the sticky Orchestrator.
  function rings() {
    if (!geometry) return
    for (const [key,spot] of geometry) {
      const outside = key !== "lead" && (spot.bottom < scrollTop-80 || spot.top > scrollTop+height+80)
      const entry = cache.get(key)
      if (entry.outside === outside) continue
      entry.outside = outside
      entry.row.classList.toggle("outside",outside)
    }
  }
  function draw(ease) {
    if (!geometry) return
    const spots = glide ? new Map(geometry) : geometry
    if (glide) for (const key of glide.keys()) {
      const spot = spots.get(key)
      if (!spot) continue
      const dy = shift(key)
      spots.set(key,{...spot,y:spot.y+dy,bottom:spot.bottom+dy,text:{...spot.text,y:spot.text.y+dy}})
    }
    edges.draw(rows,spots,ease)
    flights.place(spots,data.agents,scrollTop,height)
  }
  // A folded row fades above the rows that close its gap.
  function vanish(row,top) {
    row.inert = true
    row.style.top = top+"px"
    tree.append(row)
    later(120,() => { if (row.inert) row.remove() })
  }
  // Rows glide to a new place together with their lines and messages.
  function shift(key) {
    if (!glide?.has(key)) return 0
    const {animation,by} = glide.get(key)
    return by*(1-(animation.effect.getComputedTiming().progress ?? 1))
  }
  function follow(token) {
    if (glide !== token || !token) return
    const moving = [...glide.values()].some(({animation}) => animation.playState !== "finished")
    if (!moving) glide = null
    draw()
    if (moving) requestAnimationFrame(() => follow(token))
  }
  function slide(places) {
    const next = new Map()
    for (const [key,top] of places) {
      const by = geometry.has(key) ? top-geometry.get(key).top : 0
      if (Math.abs(by) >= .5) next.set(key,by)
    }
    for (const {animation} of glide?.values() || []) animation.cancel()
    glide = next.size ? new Map([...next].map(([key,by]) => [key,{by,animation:cache.get(key).row.animate(
      [{transform:"translateY("+by+"px)"},{transform:"none"}],{duration:240,easing:"cubic-bezier(.4,0,.2,1)"})}])) : null
    if (glide) requestAnimationFrame(((token) => () => follow(token))(glide))
  }
  function paint(still) {
    const before = rows.find(row => row.key === current)
    const ease = !still && !motion.matches && rows.length > 0 && !!geometry
    const previous = rows, fresh = []
    rows = branches(data.root,prefs,hold)
    const changed = !geometry || previous.length !== rows.length || rows.some((item,i) => {
      const old = previous[i]
      return old.key !== item.key || old.depth !== item.depth || old.folded !== item.folded ||
        old.agent !== item.agent || old.parent?.key !== item.parent?.key || old.family !== item.family ||
        (old.state === "queued") !== (item.state === "queued")
    })
    const places = ease && changed ? new Map([...geometry].map(([key,spot]) => [key,spot.top+shift(key)])) : null
    const visible = new Set(rows.map(item => item.key))
    let parent = before
    while (parent && !visible.has(parent.key)) parent = parent.parent
    current = parent?.key || "lead"
    const restore = tree.contains(document.activeElement)
    for (const [key,{row}] of cache) if (!visible.has(key) && row.parentNode && !row.inert) {
      if (ease && !row.classList.contains("leaving")) vanish(row,places.get(key))
      else row.remove()
      row.classList.remove("leaving")
    }
    rows.forEach((item,index) => {
      const node = entry(item)
      if (node.row.inert) {
        node.row.inert = false
        node.row.style.top = ""
      }
      update(node,item)
      const tab = item.key === current ? 0 : -1
      if (node.row.getAttribute("tabindex") !== String(tab)) node.row.tabIndex = tab
      const next = tree.children[index+2]
      if (next !== node.row) tree.insertBefore(node.row,next || null)
      if (ease && !geometry.has(item.key)) fresh.push(node.row)
    })
    if (restore && !tree.contains(document.activeElement)) focus(current)
    header()
    if (changed) measure(ease,places,fresh)
  }
  function render(view) {
    if (!prefs || view.run !== run) reset(view.run)
    const previous = data
    data = outline(view)
    const changes = [], grades = []
    for (const item of data.all) {
      const old = previous?.nodes.get(item.key)
      if (!closed(item)) hold.delete(item.key)
      if (view.replay) continue
      if (old?.state === item.state) {
        if (item.grade?.showScore && gradeSummary(old) !== gradeSummary(item)) grades.push(item)
        continue
      }
      if (closed(item)) settle(item)
      changes.push(item)
    }
    question = data.agents.get(view.question?.id)
    const notices = []
    for (const {id,question} of view.questions) {
      const row = data.agents.get(id)
      if (!row || !question.referred) continue
      row.userQuestion = true
      if (!announced.has(question.seq)) {
        announced.add(question.seq)
        let parent = row.parent
        while (parent) {
          prefs.folded.delete(parent.key)
          parent = parent.parent
        }
        notices.push(row.role+" "+row.id+" asks · "+question.text)
      }
    }
    if (notices.length) $("tree-status").textContent = notices.join(". ")
    else if (changes.length || grades.length) {
      $("tree-status").textContent = [...changes,...grades].map(row => summary([row.title,row.status,gradeSummary(row),row.extra])).join(". ")
    }
    paint(view.replay)
    for (const item of changes) {
      const row = cache.get(item.key)?.row
      if (!row?.isConnected) continue
      if (motion.matches) transient(row,"flash",closed(item) ? 1200 : 1500)
      else if (previous?.nodes.has(item.key)) transient(row,"changed",260)
    }
    flights.send(view.arrivals || [],view.rejections)
    details.render(data,view.traffic)
    offscreen()
    return question
  }
  function offscreen() {
    const row = question && cache.get(question.key)?.row
    if (!row?.isConnected || !scroll.clientHeight) {
      jump.hidden = true
      return
    }
    const rect = row.getBoundingClientRect(), box = scroll.getBoundingClientRect()
    jump.hidden = rect.bottom >= box.top+cache.get("lead").row.offsetHeight && rect.top <= box.bottom
    if (!jump.hidden) {
      jump.replaceChildren(icon("locate"),"Question from ",person(question))
      label(jump,"Jump to question from "+question.role+" "+question.id)
    }
  }
  function focus(key) {
    const row = cache.get(key)?.row
    if (!row?.isConnected) return
    cache.get(current).row.tabIndex = -1
    current = key
    row.tabIndex = 0
    row.focus({preventScroll:true})
    if (key === "lead") scroll.scrollTop = 0
    else row.scrollIntoView({block:"nearest"})
    offscreen()
  }
  function disclose(item) {
    const set = item.type === "history" ? prefs.history : item.type ? prefs.extra : prefs.folded
    const key = item.type ? item.parent.key : item.key
    if (set.has(key)) set.delete(key)
    else set.add(key)
    prefs.save()
    paint()
    focus(item.key)
  }
  function activate(item,toggle) {
    focus(item.key)
    if (item.type || toggle) disclose(item)
    else details.show(item.key)
  }
  tree.onclick = event => {
    const key = event.target.closest(".node")?.dataset.key
    const item = rows.find(row => row.key === key)
    if (item) activate(item,event.target.closest(".toggle"))
  }
  tree.onkeydown = event => {
    if (event.altKey || event.ctrlKey || event.metaKey) return
    const i = rows.findIndex(row => row.key === event.target.closest(".node")?.dataset.key)
    const item = rows[i], key = event.key
    if (!item) return
    const branch = item.type || item.children.length
    const open = item.type ? item.expanded : !item.folded
    if (key === "Home") focus("lead")
    else if (key === "End") focus(rows.at(-1).key)
    else if (key === "ArrowDown") focus(rows[i+1]?.key)
    else if (key === "ArrowUp") focus(rows[i-1]?.key)
    else if (branch && (key === "ArrowLeft" && open || key === "ArrowRight" && !open)) disclose(item)
    else if (key === "ArrowLeft") focus(item.parent?.key)
    else if (key === "ArrowRight" && branch) focus(rows[i+1]?.key)
    else if (key === "Enter" || key === " ") activate(item,event.target.closest(".toggle"))
    else return
    event.preventDefault()
  }
  $("fold").onclick = () => {
    if (prefs.folded.size) prefs.folded.clear()
    else for (const item of data.all) if (item.children.length) prefs.folded.add(item.key)
    prefs.save()
    paint()
  }
  $("all-done").onclick = () => {
    if (prefs.history.size) prefs.history.clear()
    else {
      prefs.folded.clear()
      for (const item of data.all) if (closed(item)) prefs.history.add(item.parent.key)
    }
    prefs.save()
    paint()
    tree.querySelector(".secondary[data-type=history]")?.scrollIntoView({block:"nearest"})
  }
  $("rail-reply").onclick = reply
  jump.onclick = () => focus(question.key)
  document.addEventListener("visibilitychange",() => {
    if (document.hidden) flights.hide()
    else measure()
  })
  scroll.onscroll = () => {
    scrollTop = scroll.scrollTop
    rings()
    flights.scroll(scrollTop,height)
    offscreen()
  }
  tree.onpointermove = tree.onpointerdown = () => { pointed = performance.now() }
  // The jump button can change the viewport it describes. Write in the
  // next frame, outside ResizeObserver's delivery cycle.
  let pending = false
  const observer = new ResizeObserver(() => {
    if (pending) return
    pending = true
    requestAnimationFrame(() => {
      pending = false
      measure()
    })
  })
  for (const target of [tree,scroll,$("dock")]) observer.observe(target)
  function describe(id) {
    const row = data?.agents.get(id)
    if (row) return {title:row.title,family:row.family}
  }
  return {render,reset,describe,close:details.close,show:id => details.show(data?.agents.get(id)?.key || data?.nodes.get(id)?.key)}
}
