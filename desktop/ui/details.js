import {element, label, mark, person} from "./marks.js"

const $ = id => document.getElementById(id)
const kinds = {done:"Result",note:"Note",answer:"Answer",question:"Question",brief:"Brief"}
const summary = values => values.filter(Boolean).join(" · ")

export function createDetails({cache,focus,changes,hasWorktree}) {
  const card = $("card")
  let data, traffic, current, opener, checking

  const actor = id => data.agents.get(id) || {role:"Worker",id}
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
    card.style.maxHeight = Math.min(520,limit-8)+"px"
    const top = cache.get(current)?.row.getBoundingClientRect().top || 16
    card.style.top = Math.max(8,Math.min(top-8,limit-card.offsetHeight))+"px"
    card.style.left = Math.min($("sidebar").offsetWidth+8,innerWidth-card.offsetWidth-8)+"px"
  }
  // Agent snapshots can omit workspace information. Check only the open
  // card, once per agent, and ignore a late response after a run change.
  function worktree(row) {
    const {agent,sub,workspace} = row
    if (checking && checking.agent === agent) return
    const request = checking = {agent}
    $("changes").hidden = true
    if (!agent || agent === "lead" || sub || workspace === "shared") return
    if (workspace === "own") $("changes").hidden = false
    else if (hasWorktree) hasWorktree(agent).then(found => {
      if (request !== checking || !found) return
      $("changes").hidden = false
      place()
    }).catch(() => {})
  }
  function refresh() {
    const row = data.nodes.get(current)
    if (!row) return close()
    const {title,key,id,role,model,via,agent,access,effort,source,brief,step,say,result,progress} = row
    const offset = card.scrollTop
    label(card,title)
    card.dataset.family = row.family
    const body = $("card-body")
    const meta = element("p","meta")
    const parent = row.parent
    meta.append(mark(row.family),summary([id,row.task && key !== id && key,role,model,
      via && "via Antigravity",row.sub && "Claude subagent",row.inherited && "Inherited from "+[parent.role,parent.id].filter(Boolean).join(" ")]))
    body.replaceChildren(element("h2","",title),meta)
    function paragraph(text) {
      if (text) body.append(element("p","",text))
    }
    paragraph(summary([effort && effort+" effort"+(source ? " ("+source+")" : ""),access && access+" access",
      row.cost != null && "Est. $"+row.cost.toFixed(4)]))
    paragraph(summary([row.status,row.reason && !row.status.includes(row.reason) && row.reason,progress,step]))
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
    worktree(row)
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
    cache.get(key)?.row.classList.add("chosen")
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
