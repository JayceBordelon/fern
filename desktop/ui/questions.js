import {element, icon, label, person} from "./marks.js"

const $ = id => document.getElementById(id)

// The roster contains internal questions too. Wait until the Orchestrator
// brings an open one into the conversation before prompting the person.
export function createQuestions(focusChat) {
  const chip = $("question"), input = $("message")
  const sent = new Map()
  let current, context
  function show() {
    chip.hidden = !current
    chip.toggleAttribute("data-context",!!context)
    input.placeholder = context ? "Reply via the Orchestrator…" : "How can I help?"
    if (context) input.setAttribute("aria-describedby","reply-context")
    else input.removeAttribute("aria-describedby")
    chip.replaceChildren()
    if (!current) return
    const {row,question} = current
    const title = element("strong")
    title.append(person(row)," asks")
    const body = element(context ? "div" : "button",context ? "" : "ask")
    body.append(title,element("span","asked",question.text))
    chip.append(body)
    if (context) {
      body.id = "reply-context"
      body.append(element("span","via","Via Orchestrator"))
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
    context = current
    show()
    focusChat()
  }
  function update(item,row) {
    if (current?.question.seq === item?.question.seq && current?.row?.role === row?.role &&
        current?.row?.family === row?.family) return
    if (context && context.question.seq !== item?.question.seq) context = null
    current = row && item ? {row,question:item.question} : null
    show()
  }
  function reset() {
    sent.clear()
    current = context = null
    show()
  }
  function answer(msg) {
    if (msg.kind !== "answer" || msg.from !== "lead" || sent.get(msg.re) !== msg.to) return
    sent.delete(msg.re)
    const receipt = element("div","turn-end","Orchestrator relayed your answer to "+msg.to)
    $("messages").append(receipt)
  }
  document.addEventListener("fern-quote",({detail}) => {
    if (!context) return
    const {row,question} = context
    const quote = row.role+" "+row.id+" asks (#"+question.seq+")\n"+question.text
    detail.text = quote.replace(/^/gm,"> ")+"\n\n"+detail.text
    detail.accept = () => {
      sent.set(question.seq,row.agent)
      clear()
    }
  })
  return {reply,clear,update,reset,answer}
}
