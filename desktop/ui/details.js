import {element, label, mark, person} from "./marks.js"
import {rubricDetails} from "./rubric.js"

const $ = id => document.getElementById(id)
const kinds = {done:"Result",note:"Note",answer:"Answer",question:"Question",brief:"Brief"}
const summary = values => values.filter(Boolean).join(" · ")

export function createDetails({cache,focus,changes,worktree}) {
  const card = $("card")
  const criterionOrder = new Set()
  let data, traffic, current, opener, checking

  const actor = id => data.agents.get(id) || {role:"Agent",id}
  function party(id) {
    return Array.isArray(id) ? element("span","",id.length+" agents") : person(actor(id))
  }
  function kind({from,to,kind}) {
    if (Array.isArray(to)) return "Broadcast"
    if (kind === "note" && from !== "lead" && to !== "lead" && actor(from).parent !== actor(to)) return "Peer note"
    return kinds[kind]
  }
  function routeLine(msg) {
    const line = element("span","route-line")
    line.append(party(msg.from),element("span","to","to"),party(msg.to))
    return line
  }

  function close(restore = false) {
    if (!current) return false
    cache.get(current)?.row.classList.remove("chosen")
    cache.get(current)?.row.removeAttribute("aria-selected")
    card.hidden = true
    if (restore) {
      if (opener?.isConnected && opener.getClientRects().length) opener.focus({preventScroll:true})
      else focus(cache.get(current)?.row.isConnected ? current : "lead")
    }
    current = checking = null
    return true
  }
  function place() {
    if (!current) return
    const dock = $("dock")
    const limit = dock.hidden ? innerHeight-8 : Math.max(90,dock.getBoundingClientRect().top-8)
    card.style.maxHeight = Math.min(data.nodes.get(current)?.grade ? 720 : 520,limit-8)+"px"
    const top = cache.get(current)?.row.getBoundingClientRect().top || 16
    card.style.top = Math.max(8,Math.min(top-8,limit-card.offsetHeight))+"px"
    card.style.left = Math.min($("sidebar").offsetWidth+8,innerWidth-card.offsetWidth-8)+"px"
  }
  // Agent snapshots can omit workspace information, and Fern removes a finished agent's worktree.
  // Check only the open card, once per agent and state, and ignore a late response.
  function check(row) {
    const {agent,sub,state,workspace} = row
    if (checking?.agent === agent && checking.state === state) return
    const request = checking = {agent,state}
    const own = agent && agent !== "lead" && !sub && workspace !== "shared"
    $("changes").hidden = !own || workspace !== "own"
    if (own) worktree(agent).then(group => {
      if (request !== checking) return
      if (group?.removed) request.removed = group.files ? "Worktree removed, branch kept." : group.notice
      $("changes").hidden = !(group?.files || workspace === "own" && !group?.removed)
      refresh()
    }).catch(() => {})
  }
  function refresh() {
    const row = data.nodes.get(current)
    if (!row) return close()
    const {title,key,id,role,model,via,agent,access,choice,brief,step,say,result,progress} = row
    const offset = card.scrollTop
    label(card,title)
    card.dataset.family = row.family
    check(row)
    const body = $("card-body")
    const meta = element("p","meta")
    const parent = row.parent
    meta.append(mark(row.family),summary([id,row.task && key !== id && key,role,model,
      via && "via Antigravity",row.sub && "Claude subagent",row.inherited && "Inherited from "+[parent.role,parent.id].filter(Boolean).join(" ")]))
    body.replaceChildren(element("h2","",title),meta)
    function paragraph(text) {
      if (text) body.append(element("p","",text))
    }
    paragraph(summary([...choice,access && access+" access",
      row.cost != null && "Est. $"+row.cost.toFixed(4)]))
    paragraph(summary([row.status !== row.grade?.label && row.status,row.grade?.attempt,
      row.reason && !row.status.includes(row.reason) && row.reason,progress,step]))
    rubricDetails(body,row,criterionOrder)
    if (row.grade && (checking.removed || row.task.folder || say || brief)) body.append(element("h3","","Task"))
    paragraph(checking.removed || row.task?.folder && "Worktree kept. "+row.task.folder)
    paragraph(say)
    paragraph(brief)
    if (result) {
      body.append(element("h3","","Result"))
      paragraph(result)
    }
    const history = traffic.filter(m => agent && (m.from === agent || [m.to].flat().includes(agent)))
    if (history.length) body.append(element("h3","","Messages"))
    for (const msg of history.reverse()) {
      const section = element("section")
      section.append(element("strong","",kind(msg)),routeLine(msg),element("p","",msg.text))
      body.append(section)
    }
    $("changes").onclick = () => {
      close(true)
      changes(agent,title)
    }
    place()
    card.scrollTop = offset
  }
  function show(key) {
    if (!key) return
    if (key === current) return close(true)
    close()
    opener = document.activeElement
    current = key
    criterionOrder.clear()
    cache.get(key)?.row.classList.add("chosen")
    cache.get(key)?.row.setAttribute("aria-selected","true")
    card.hidden = false
    refresh()
    card.scrollTop = 0
    card.focus({preventScroll:true})
  }
  $("close-card").onclick = () => close(true)
  document.addEventListener("pointerdown",event => {
    if (current && !event.target.closest("#card,.node")) close()
  })
  return {
    show,close,place,open:() => !!current,
    reset() {
      close()
      $("card-body").replaceChildren()
    },
    render(next, events) {
      data = next
      traffic = events
      if (current) refresh()
    }
  }
}
