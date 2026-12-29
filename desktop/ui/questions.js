import {element, icon, label, person} from "./marks.js"

const $ = id => document.getElementById(id)

// The roster contains internal questions too. Wait until the Orchestrator
// brings an open one into the conversation before prompting the person.
export function createQuestions(focusChat) {
  const chip = $("question"), input = $("message")
  // The user's answers by question, until the Orchestrator relays them or someone is faster.
  const sent = new Map()
  let current, context
  function show() {
    const open = context || current
    chip.hidden = !open
    chip.toggleAttribute("data-context",!!context)
    input.placeholder = context ? "Reply via the Orchestrator…" : "How can I help?"
    if (context) input.setAttribute("aria-describedby","reply-context")
    else input.removeAttribute("aria-describedby")
    chip.replaceChildren()
    document.dispatchEvent(new CustomEvent("fern-context"))
    if (!open) return
    const {row,question} = open
    const title = element("strong")
    title.append(person(row)," asks")
    const body = element(context ? "div" : "button",context ? "" : "ask")
    body.append(title,element("span","asked",question.text))
    chip.append(body)
    if (context) {
      body.id = "reply-context"
      body.append(element("span","via",context.late || "Via Orchestrator"))
      const close = element("button","icon")
      label(close,"Clear reply context","Clear reply context (Esc)")
      close.append(icon("x"))
      close.onclick = clear
      chip.append(close)
    } else {
      body.append(element("span","reply-link","Reply in chat"))
      label(body,row.role+" "+row.id+" asks. "+question.text+" Reply in chat")
      body.onclick = reply
    }
  }
  function clear() {
    if (!context) return false
    context = null
    show()
    input.focus()
    return true
  }
  function reply() {
    context = current && {...current}
    show()
    focusChat()
  }
  function update(item,row) {
    if (current?.question.seq === item?.question.seq && current?.row?.role === row?.role &&
        current?.row?.family === row?.family) return
    current = row && item ? {row,question:item.question} : null
    show()
  }
  function reset() {
    sent.clear()
    current = context = null
    show()
  }
  // An answer goes through the Orchestrator, so someone else can be faster. The daemon then
  // refuses the late one, which only the Orchestrator would see.
  function settle(msg) {
    // An answer that the daemon refused reached nobody.
    if (msg.rejected?.length) return
    const closes = (seq,row) => msg.kind === "answer" ? msg.re === seq :
      msg.kind === "done" && msg.from === row.agent && msg.seq > seq
    const who = msg.from === "lead" ? "The Orchestrator" : msg.from
    if (context && closes(context.question.seq,context.row)) {
      context.late = who+(msg.kind === "done" ? " already finished" : " answered first")
      if (!input.value.trim()) context = null
      show()
    }
    for (const [seq,{row,delivered}] of sent) {
      if (!closes(seq,row)) continue
      sent.delete(seq)
      const text = msg.kind === "done" ? who+" finished before your reply arrived" :
        msg.from === "lead" && delivered ? "Orchestrator relayed your answer to "+row.id :
        who+" answered "+row.id+" before your reply arrived"
      $("messages").append(element("div","turn-end",text))
    }
  }
  document.addEventListener("fern-quote",({detail}) => {
    if (!context) return
    const {row,question} = context
    const quote = row.role+" "+row.id+" asks (#"+question.seq+")\n"+question.text
    detail.text = quote.replace(/^/gm,"> ")+"\n\n"+detail.text
    const answer = {row,delivered:false}
    detail.accept = () => {
      if (!context?.late) sent.set(question.seq,answer)
      clear()
    }
    detail.settled = result => {
      answer.delivered = result === "sent"
      if (result === "removed" && sent.get(question.seq) === answer) sent.delete(question.seq)
    }
  })
  return {reply,clear,update,reset,settle}
}
