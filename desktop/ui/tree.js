import {outline, branches, busy, closed} from "./outline.js"
import {edges} from "./edges.js"
import {element, icon, label, lab, mark, leafToggle, person} from "./marks.js"
import {createDetails} from "./details.js"
import {branchPreferences} from "./layout.js"

const $ = id => document.getElementById(id)
const span = (name,text) => element("span",name,text)
const summary = list => list.filter(Boolean).join(" · ")

function badge(item, nested) {
  if (item.userQuestion || nested.some(row => row.userQuestion)) return element("b","badge","?")
  if (item.state === "failed" || nested.some(row => row.state === "failed")) return element("b","badge bad","!")
  if (!closed(item)) return null
  if (item.state !== "done") return element("b","badge stopped","×")
  const check = element("b","badge ok")
  check.append(icon("check"))
  return check
}

// The row and its disc survive state changes, retitles and temporary folds.
function update(entry, item) {
  const {row,face,copy,toggle} = entry
  const {key,title,role,model,via,state,id,status,extra,folded} = item
  row.style.setProperty("--depth",Math.min(4,item.depth))
  row.setAttribute("aria-level",item.depth+1)
  if (item.type) {
    row.dataset.type = item.type
    row.classList.add("secondary")
    row.setAttribute("aria-expanded",item.expanded)
    face.replaceChildren(icon(item.type === "history" ? "check" : "bud"))
    copy.textContent = title
    label(row,(item.expanded ? "Hide " : "Show ")+title)
    return
  }
  const nested = folded ? item.nested : []
  const rollup = nested.length ? nested.length+(nested.length === 1 ? " task" : " tasks")+
    " · "+nested.filter(busy).length+" working" : ""
  const progress = state !== "queued" && !closed(item) && !folded && state !== "failed" && item.progress
  const branch = !!item.children.length
  const alert = badge(item,nested)
  const description = summary([title,id,key === "lead" ? null : role,model,via && "via Antigravity",
    item.sub && "Claude subagent",item.inherited && "Inherited",status,extra,progress,item.step,item.say,
    item.questionText,item.result && item.result !== extra && item.result,rollup,nested.some(t => t.userQuestion) && "Question",
    nested.some(t => t.state === "failed") && "Failed task"])
  const signature = [description,item.family,state,branch,!!item.userQuestion].join("|")
  if (entry.signature === signature) return
  entry.signature = signature
  row.dataset.id = item.agent || ""
  row.dataset.state = state
  row.dataset.family = item.family
  row.classList.toggle("needs",!!item.userQuestion)
  label(row,description)
  face.replaceChildren(mark(item.family))
  if (alert) face.append(alert)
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
  else {
    const third = span("row3")
    third.append(span("state",status))
    if (extra) third.append(span("extra","· "+extra))
    if (progress) third.append(span("progress",progress))
    copy.append(third)
  }
  if (rollup) copy.append(span("rollup",rollup))
  if (branch) {
    row.setAttribute("aria-expanded",!folded)
    toggle.setAttribute("aria-expanded",!folded)
    toggle.replaceChildren(icon(folded ? "bud" : "leafOpen"))
    label(toggle,(folded ? "Expand " : "Collapse ")+title)
    if (!toggle.parentNode) row.append(toggle)
  } else {
    row.removeAttribute("aria-expanded")
    toggle.remove()
  }
}

function models({all,running,queued}) {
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
  if (!running.length) mount.textContent = queued ? "Waiting for pickup" : "No running workers"
  label(mount,summary(["Running Fern workers",...Array.from(versions,([name,n]) => name+" × "+n)]))
}

export function createTree({reply,changes,hasWorktree}) {
  const tree = $("tree"), scroll = $("tree-scroll"), jump = $("offscreen")
  const motion = matchMedia("(prefers-reduced-motion: reduce)")
  const cache = new Map(), hold = new Map(), timers = new Set(), announced = new Set()
  const draw = edges(tree,cache)
  const details = createDetails({cache,focus,changes,trace,hasWorktree})
  let run, prefs, data, rows = [], current = "lead", question, route, routeTimer
  function later(ms,fn) {
    const timer = setTimeout(() => {
      timers.delete(timer)
      fn()
    },ms)
    timers.add(timer)
    return timer
  }
  function reset(next) {
    for (const timer of timers) clearTimeout(timer)
    timers.clear()
    hold.clear()
    announced.clear()
    details.reset()
    for (const {row} of cache.values()) row.remove()
    cache.clear()
    data = question = route = null
    rows = []
    run = next
    prefs = branchPreferences(run)
    scroll.scrollTop = 0
    current = "lead"
  }
  function trace(message,animate) {
    clearTimeout(routeTimer)
    timers.delete(routeTimer)
    route = message
    if (data) draw(rows,data.agents,message,animate && !motion.matches)
    if (message && !details.selected()) routeTimer = later(1500,() => trace(null))
  }
  function transient(row,name,duration) {
    row.classList.add(name)
    later(duration,() => row.classList.remove(name))
  }
  function settle(item) {
    const key = item.key
    hold.set(key,item)
    const active = () => hold.get(key) === item && data.nodes.has(key) && closed(data.nodes.get(key))
    function release() {
      if (!active()) return
      const row = cache.get(key)?.row
      // Never move a different target under the pointer or keyboard.
      const locked = () => tree.matches(":hover") || tree.contains(document.activeElement) || details.open()
      if (locked()) return later(250,release)
      if (!motion.matches) row?.classList.add("leaving")
      later(motion.matches ? 0 : 240,() => {
        row?.classList.remove("leaving")
        if (!active()) return
        if (locked()) return release()
        hold.delete(key)
        paint()
      })
    }
    later(1200,release)
  }
  function header() {
    const {all,count,slots,queued,paused,finished,done} = data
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
      const row = element("div","node"), face = span("face"), copy = span("copy")
      const toggle = element("button","toggle")
      toggle.tabIndex = -1
      face.setAttribute("aria-hidden","true")
      row.setAttribute("role","treeitem")
      row.dataset.key = item.key
      row.append(face,copy)
      if (item.type) row.append(leafToggle())
      cache.set(item.key,{row,face,copy,toggle})
    }
    return cache.get(item.key)
  }
  function measure() {
    if (!data) return
    draw(rows,data.agents,route,false)
    offscreen()
    details.place()
  }
  function paint() {
    const before = rows.find(row => row.key === current)
    rows = branches(data.root,prefs,hold)
    const visible = new Set(rows.map(item => item.key))
    let parent = before
    while (parent && !visible.has(parent.key)) parent = parent.parent
    current = parent?.key || "lead"
    const restore = tree.contains(document.activeElement)
    for (const [key,{row}] of cache) if (!visible.has(key) && row.parentNode) row.remove()
    rows.forEach((item,index) => {
      const node = entry(item)
      update(node,item)
      node.row.tabIndex = item.key === current ? 0 : -1
      const next = tree.children[index+1]
      if (next !== node.row) tree.insertBefore(node.row,next || null)
    })
    if (restore && !tree.contains(document.activeElement)) focus(current)
    header()
    measure()
  }
  function render(view) {
    if (!prefs || view.run !== run) reset(view.run)
    const previous = data
    data = outline(view)
    const changes = [], siblings = new Map()
    for (const item of data.all) {
      const old = previous?.nodes.get(item.key)
      if (!closed(item)) hold.delete(item.key)
      if (view.replay || old?.state === item.state) continue
      if (closed(item)) settle(item)
      changes.push(item)
    }
    question = data.agents.get(view.question?.id)
    const notices = []
    if (view.lead.own) for (const {id,question} of view.questions) {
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
    else if (changes.length) {
      $("tree-status").textContent = changes.map(row => summary([row.title,row.status,row.extra])).join(". ")
    }
    paint()
    for (const item of changes) {
      const row = cache.get(item.key)?.row
      if (!row?.isConnected) continue
      if (motion.matches) transient(row,"flash",closed(item) ? 1200 : 1500)
      else if (item.state === "queued") {
        const delay = siblings.get(item.parent) || 0
        siblings.set(item.parent,delay+60)
        row.style.setProperty("--delay",delay+"ms")
        transient(row,"growing",180+delay)
      } else if (previous?.nodes.get(item.key)?.state === "queued") transient(row,"arriving",420)
    }
    details.render(data,view.traffic,view.replay)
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
  scroll.onscroll = offscreen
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
  return {render,reset,describe,close:details.close,show:id => details.show(data?.agents.get(id)?.key)}
}
