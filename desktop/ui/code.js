import {button, createReader, element, visibleText} from "./diff.js"
import {createEdits} from "./edits.js"

const $ = id => document.getElementById(id)
const rank = id => id === "lead" ? 0 : Number(id.slice(1))
const authorName = id => id === "lead" ? "Orchestrator" : id
const key = ({author, path}) => author + "/" + path
const status = {A:"Added", "?":"Untracked", D:"Deleted", M:"Modified", T:"Type changed"}

export function createCode(invoke, layer, describe) {
  const views = $("run-views"), panel = $("code"), agents = $("agents-view"), code = $("code-view")
  const side = element("aside", "code-sidebar")
  const header = element("div", "files-head"), count = element("span", "files-count")
  const list = element("div", "code-files"), empty = element("p", "code-notice")
  const all = button("all-files", "All files", () => show(""))
  const reader = createReader(invoke)
  const edits = createEdits(invoke)
  const groups = new Map(), buttons = new Map()
  let run, filter, selected, last, timer, version = 0, pending = new Map()
  let busy = false, after = -1

  header.append(count, all)
  side.append(header, list)
  empty.setAttribute("role", "status")
  panel.append(side, empty, reader.node)

  function select(file, live = false) {
    if (selected) buttons.get(key(selected))?.setAttribute("aria-current", "false")
    selected = file
    reader.node.hidden = !file
    empty.hidden = !!file
    if (!file) {
      reader.clear()
      return
    }
    buttons.get(key(file))?.setAttribute("aria-current", "true")
    return reader.show({run, ...file}, live)
  }

  function draw(changes) {
    const files = [], sections = []
    const focused = document.activeElement, offset = list.scrollTop
    buttons.clear()
    for (const {author, files:paths = {}, notice} of [...groups.values()].sort((a,b) => rank(a.author) - rank(b.author))) {
      if (filter && author !== filter || !notice && !Object.keys(paths).length) continue
      const group = element("section", "file-group")
      const heading = element("h3", "file-author", authorName(author))
      const name = describe(author)
      if (name) heading.append(element("span", "author-model", name))
      group.append(heading)
      if (notice) group.append(element("p", "code-notice", notice))
      for (const [path, kind] of Object.entries(paths)) {
        const file = {author, path}, id = key(file)
        files.push(file)
        const item = button("code-file", "", () => select(file))
        item.dataset.file = id
        item.dataset.kind = kind
        item.title = visibleText(path) + " · " + status[kind]
        item.setAttribute("aria-label", item.title)
        const text = element("span", "file-path")
        const slash = path.lastIndexOf("/")
        text.append(element("span", "file-name", visibleText(path.slice(slash + 1))))
        if (slash >= 0) text.append(element("span", "file-folder", visibleText(path.slice(0,slash))))
        item.append(element("span", "file-kind", kind), text)
        if (changes.has(id)) {
          item.classList.add("touched")
          setTimeout(() => item.classList.remove("touched"), 1800)
        }
        buttons.set(id, item)
        group.append(item)
      }
      sections.push(group)
    }
    list.replaceChildren(...sections)
    list.scrollTop = offset
    buttons.get(focused?.dataset?.file)?.focus({preventScroll:true})
    count.textContent = (filter ? authorName(filter) + " · " : "") + files.length + (files.length === 1 ? " file" : " files")
    all.hidden = !filter
    if (selected && buttons.has(key(selected))) {
      buttons.get(key(selected)).setAttribute("aria-current", "true")
      if (changes.has(key(selected)) || !changes.size) return reader.refresh(changes.size > 0)
      return
    }
    const next = files.find(file => key(file) === last) || files[0]
    empty.textContent = files.length ? "" : sections.length ? "No preview available." :
      filter ? "No file changes from " + authorName(filter) + "." : "No files changed in this run."
    const loaded = select(next, !!next && changes.has(key(next)))
    if (next) buttons.get(key(next)).scrollIntoView({block:"nearest"})
    return loaded
  }

  // Coalesce saves without delaying a steady stream of writes indefinitely.
  // A late response can never reopen a previous run or worker.
  async function refresh(full = false) {
    if (panel.hidden || !run) return
    const changes = pending, token = version
    pending = new Map()
    const authors = new Set(changes.values())
    const author = filter || (!full && authors.size === 1 ? [...authors][0] : null)
    busy = true
    try {
      const result = await invoke("code_files", {run, author})
      if (version !== token) return
      if (author) groups.delete(author)
      else groups.clear()
      for (const group of result) groups.set(group.author, group)
      await draw(changes)
    } catch (error) {
      if (version !== token) return
      empty.textContent = String(error)
      select(null)
    } finally {
      if (version === token) {
        busy = false
        if (pending.size) schedule()
      }
    }
  }
  function schedule() {
    if (timer || busy) return
    timer = setTimeout(() => {
      timer = null
      refresh()
    }, 100)
  }
  function cancel() {
    version++
    clearTimeout(timer)
    timer = null
    pending.clear()
    busy = false
  }
  function show(author = filter) {
    cancel()
    layer.close()
    panel.hidden = false
    agents.setAttribute("aria-pressed", "false")
    code.setAttribute("aria-pressed", "true")
    if (filter !== author) {
      filter = author
      list.replaceChildren()
      count.textContent = ""
      all.hidden = !filter
      if (filter) select(null)
    }
    if (!selected) empty.textContent = "Reading changes…"
    return refresh(true)
  }
  function hide() {
    cancel()
    panel.hidden = true
    agents.setAttribute("aria-pressed", "true")
    code.setAttribute("aria-pressed", "false")
  }
  code.onclick = () => show()
  agents.onclick = hide
  // A click on an already focused button can leave :focus-visible set.
  const chat = $("chat")
  chat.addEventListener("pointerdown", () => { chat.dataset.codePointer = "" }, true)
  document.addEventListener("keydown", () => { delete chat.dataset.codePointer }, true)
  document.addEventListener("keydown", event => {
    if (!run || event.defaultPrevented || event.isComposing || event.repeat || event.altKey || event.metaKey ||
        event.shiftKey || event.key !== (event.ctrlKey ? "`" : "c") ||
        !event.ctrlKey && event.target.closest("input,textarea,select,[contenteditable]") ||
        !$("terminal").hidden || document.querySelector("dialog[open],.picker-list")) return
    event.preventDefault()
    if (panel.hidden) show()
    else hide()
    if (!event.target.closest("textarea")) (panel.hidden ? agents : code).focus()
  })
  return {
    reset(next) {
      hide()
      run = next
      edits.reset(next)
      views.hidden = !next
      after = -1
      filter = last = ""
      groups.clear()
      buttons.clear()
      list.replaceChildren()
      count.textContent = ""
      all.hidden = true
      select(null)
    },
    worker(author) {
      show(author)
      code.focus({preventScroll:true})
    },
    file(row, live) {
      if (row.run_id !== run || !Number.isSafeInteger(row.seq) || row.seq <= after ||
          !/^(lead|w\d+)$/.test(row.agent_id) || typeof row.path !== "string") return
      after = row.seq
      last = key({author:row.agent_id, path:row.path})
      if (live && row.agent_id === "lead") edits.change(row.path)
      if (!live || panel.hidden || filter && filter !== row.agent_id) return
      pending.set(last, row.agent_id)
      schedule()
    },
    connected() {
      if (!panel.hidden) {
        cancel()
        refresh(true)
      }
    }
  }
}
