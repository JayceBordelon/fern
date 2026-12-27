// A command that the user typed after a `!`, with what it prints.
import {element} from "./marks.js"
import {toolIcon} from "./tool-icons.js"

// The daemon keeps this many characters and sends the exact text once the command is over.
const LIMIT = 30000
const ends = {running:"Running",stopping:"Stopping…",stopped:"Stopped",interrupted:"Interrupted",failed:"Failed"}
const looks = {running:"inProgress",stopping:"inProgress",stopped:"interrupted",interrupted:"interrupted"}

// Adds what an event says to a row of the daemon.
export function grow(row,{text,cut,file}) {
  Object.assign(row,{output:row.output+text,cut,file})
  // Not at every line, because the page then draws all of it again.
  if (row.output.length > LIMIT*1.5) row.output = row.output.slice(-LIMIT).replace(/^[\udc00-\udfff]/,"")
}

function linked(text) {
  const nodes = []
  let from = 0
  for (const {0:found,index} of text.matchAll(/https:\/\/[^\s<>"'`]+/g)) {
    // The end of a sentence or a bracket around the link is not part of it.
    const href = found.replace(found.includes("(") ? /[.,;:!?]+$/ : /[.,;:!?)\]}]+$/,"")
    if (!URL.canParse(href)) continue
    const link = element("button","fern-link",href)
    link.type = "button"
    link.onclick = () => document.dispatchEvent(new CustomEvent("fern-link",{detail:{href}}))
    nodes.push(text.slice(from,index),link)
    from = index+href.length
  }
  return [...nodes,text.slice(from)].filter(Boolean)
}

export function commandRow(stop) {
  const node = element("details","tool command"), title = element("summary")
  const line = element("strong"), result = element("span","result")
  const body = element("div","printed"), output = element("pre"), tail = element("span"), note = element("p"), end = element("button")
  // What is on the page, and its last line, which can still get longer.
  let drawn = "", last = ""
  node.open = true
  title.title = "Show or hide the output"
  title.append(toolIcon("commandExecution"),line,result)
  output.tabIndex = 0
  output.setAttribute("role","region")
  output.append(tail)
  end.type = "button"
  end.append(element("kbd","","esc")," stop")
  end.setAttribute("aria-label","Stop the command")
  body.append(output,note,end)
  node.append(title,body)

  function write(text) {
    const pinned = output.scrollHeight-output.scrollTop-output.clientHeight < 24
    const open = last+text, at = open.lastIndexOf("\n")+1
    tail.before(...linked(open.slice(0,at)))
    last = open.slice(at)
    tail.replaceChildren(...linked(last))
    drawn += text
    if (pinned) output.scrollTop = output.scrollHeight
  }
  function show(row) {
    const {command,status,code,cut,file,reason} = row
    const outcome = ends[status] ?? (code === 0 ? "Succeeded" : code == null ? "Ended" : "Exit code "+code)
    node.dataset.status = looks[status] ?? (code === 0 ? "completed" : "failed")
    line.textContent = command
    if (result.textContent !== outcome) result.textContent = outcome
    title.setAttribute("aria-label",["Your command "+command,outcome].join(", "))
    output.setAttribute("aria-label","Output of "+command)
    if (row.output.startsWith(drawn)) write(row.output.slice(drawn.length))
    else {
      drawn = last = ""
      output.replaceChildren(tail)
      write(row.output)
      output.scrollTop = output.scrollHeight
    }
    output.hidden = !row.output
    note.textContent = [reason,status === "interrupted" && "The daemon stopped while it ran. Fern does not run it again.",
      cut && "The first "+cut.toLocaleString()+" characters are not shown."+(file ? " All of it is in "+file : "")].filter(Boolean).join(" ")
    note.hidden = !note.textContent
    if (status !== "running" && document.activeElement === end) title.focus({preventScroll:true})
    end.hidden = status !== "running"
    end.onclick = () => stop(row.id)
  }
  return {node,show}
}
