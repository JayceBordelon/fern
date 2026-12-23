import {button, element, parseDiff, visibleText} from "./diff.js"
import {createEdits} from "./edits.js"
import {affects, historyFor, initialMode} from "./viewer.history.js"
import {family, minified, pictured, rendered} from "./viewer.types.js"
import {createDocument} from "./viewer.reader.js"

const paths = {
  back:"M16 12H3m6-6-6 6 6 6m12-6a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0Z",
  forward:"M8 12h13m-6-6 6 6-6 6M3 12a2.5 2.5 0 1 1 5 0 2.5 2.5 0 1 1-5 0Z",
  expand:"M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5",
  restore:"M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5",
  folder:"M3 8V6q0-2 2-2h5l3 4h6q2 0 2 2v8q0 2-2 2H5q-2 0-2-2ZM3 9h18",
  close:"m6 6 12 12M18 6 6 18"
}

function icon(node, name, label) {
  node.setAttribute("aria-label", label)
  node.title = label
  const ns = "http://www.w3.org/2000/svg"
  const svg = document.createElementNS(ns, "svg")
  svg.setAttribute("viewBox", "0 0 24 24")
  svg.setAttribute("aria-hidden", "true")
  const path = document.createElementNS(ns, "path")
  path.setAttribute("d", paths[name])
  svg.append(path)
  node.replaceChildren(svg)
  return node
}

const basename = path => visibleText(path.split("/").at(-1))
const authorName = id => id === "lead" ? "Orchestrator" : id
const revealLabel = /Mac/.test(navigator.platform) ? "Reveal in Finder" : "Show in folder"
const focus = node => node.focus({preventScroll:true})

function changes(node, {plus, minus}) {
  if (plus) node.append(element("span", "plus", "+" + plus))
  if (minus) node.append(element("span", "minus", "−" + minus))
}

// Collect counts only for rows the user can see. Never queue a Git process
// per file for a large worktree.
function countVisible(list, preview) {
  const pending = new Set()
  let busy = 0
  async function drain() {
    while (pending.size && busy < 2) {
      const [node] = pending
      pending.delete(node)
      if (!node.isConnected) continue
      busy++
      try {
        const patch = await preview(node.dataset.agent, node.dataset.path)
        const stats = {plus:0, minus:0}
        for (const {rows} of parseDiff(patch)) {
          for (const {sign} of rows) {
            if (sign === "+") stats.plus++
            if (sign === "-") stats.minus++
          }
        }
        changes(node.lastElementChild, stats)
      } catch { /* Binary or unavailable files have no text counts. */ }
      busy--
    }
  }
  const observer = new IntersectionObserver(entries => {
    for (const {target, isIntersecting} of entries) {
      if (isIntersecting) {
        observer.unobserve(target)
        pending.add(target)
      }
    }
    drain()
  }, {root:list})
  return {
    watch: node => observer.observe(node),
    clear() {
      observer.disconnect()
      pending.clear()
    }
  }
}

export function createViewer(mount, {invoke, onState, describe}) {
  const edits = createEdits(invoke)
  mount.tabIndex = -1
  let run, opener, shown = null, version = 0, after = -1, timer, saving, busy = false, dirty = false
  // A file from the Orchestrator that waits because the user is reading or typing.
  let offer = null, touched = false, opening = 0
  let history = historyFor(null)
  const current = () => history.current()
  const head = element("header", "viewer-bar")
  const back = icon(button("viewer-icon", "", () => move(-1)), "back", "Back")
  const forward = icon(button("viewer-icon", "", () => move(1)), "forward", "Forward")
  const name = element("strong", "viewer-name")
  const folder = icon(button("viewer-icon", "", () => reveal(false)), "folder", revealLabel)
  const expand = button("viewer-icon", "", wide)
  const dismiss = icon(button("viewer-icon", "", close), "close", "Close viewer")
  const modes = element("div", "viewer-modes")
  const path = element("span", "viewer-path")
  const choices = element("div", "viewer-choices")
  const waiting = element("div", "viewer-offer")
  const list = element("div", "viewer-files")
  const pane = element("div", "viewer-document")
  const footer = element("footer", "viewer-info")
  const counts = countVisible(list, (author, path) => invoke("code_preview", {run, author, path, side:"diff"}))
  const reader = createDocument(pane, footer, {save, open, browser:() => reveal(true)})

  head.append(back, forward, name, folder, expand, dismiss)
  choices.setAttribute("role", "group")
  choices.setAttribute("aria-label", "View as")
  modes.append(path, choices)
  path.setAttribute("role", "group")
  path.tabIndex = pane.tabIndex = 0
  pane.setAttribute("role", "region")
  pane.setAttribute("aria-label", "Document")
  footer.setAttribute("aria-live", "polite")
  waiting.setAttribute("role", "status")
  mount.replaceChildren(head, waiting, modes, list, pane, footer)
  mount.hidden = true

  function remember() {
    if (current() && history.state.open && !busy) {
      Object.assign(current(), reader.position(), {listTop:list.scrollTop})
    }
  }

  function save() {
    clearTimeout(saving)
    remember()
    history.save()
  }

  // Nothing is being read, so the next start can open this file again.
  function settle() {
    history.state.reading = false
    save()
  }

  function scrolled() {
    clearTimeout(saving)
    saving = setTimeout(save, 120)
  }
  pane.addEventListener("scroll", scrolled)
  list.addEventListener("scroll", scrolled)
  window.addEventListener("pagehide", settle)

  function update() {
    const {open, wide, index, entries} = history.state
    mount.hidden = !open
    const active = document.activeElement
    back.disabled = index <= 0
    forward.disabled = index >= entries.length - 1
    icon(expand, wide ? "restore" : "expand", wide ? "Restore viewer" : "Expand viewer")
    waiting.replaceChildren()
    waiting.hidden = !offer
    if (offer) {
      const label = offer.path ? basename(offer.path) : authorName(offer.agent) + " · Changes"
      const text = element("span", "", "The Orchestrator suggests ")
      text.append(element("strong", "", label))
      waiting.append(text, button("viewer-accept", "Show", accept), icon(button("viewer-icon", "", decline), "close", "Not now"))
    }
    onState({open, wide, offer:!!offer})
    viewing()
    if (open && mount.contains(active) && active.disabled) focus(pane)
    history.save()
  }

  // The daemon keeps the worktree of the agent on screen.
  function viewing() {
    const agent = !mount.hidden && /^w\d+$/.test(current()?.agent) ? current().agent : null
    if (agent === shown) return
    shown = agent
    document.dispatchEvent(new CustomEvent("fern-viewing", {detail:agent}))
  }

  function clear() {
    version++
    clearTimeout(timer)
    timer = null
    busy = dirty = false
    pane.removeAttribute("aria-busy")
    counts.clear()
    reader.clear()
    list.replaceChildren()
    choices.replaceChildren()
    folder.hidden = modes.hidden = list.hidden = true
    name.textContent = name.title = ""
  }

  function reset(next) {
    settle()
    clear()
    run = next
    opener = offer = null
    after = -1
    edits.reset(run)
    history = historyFor(run)
    update()
    if (history.state.open) return load()
  }

  function close() {
    if (mount.hidden) return clear()
    settle()
    clear()
    history.state.open = history.state.wide = false
    offer = null
    update()
    if (opener?.isConnected) focus(opener)
    if (!opener || document.activeElement !== opener) document.getElementById("viewer-toggle")?.focus()
    opener = null
  }

  function wide() {
    if (mount.hidden) return open(undefined, true)
    history.state.wide = !history.state.wide
    update()
    if (!mount.contains(document.activeElement)) focus(pane)
  }

  function move(step) {
    if (!history.state.entries[history.state.index + step]) return
    save()
    history.state.index += step
    update()
    return load()
  }

  function accept() {
    const request = offer
    offer = null
    return open(request)
  }

  function decline() {
    offer = null
    update()
    focus(pane)
  }

  // The Orchestrator opens what matters by itself. It never replaces what the user opened or
  // has started to read, never takes the keyboard, and never covers a message being written.
  function suggest(request) {
    if (request.run && request.run !== run) return
    const item = current(), field = document.activeElement
    const reading = opening > 0 || !mount.hidden && item && (touched || !item.shown)
    const writing = mount.hidden && innerWidth < 960 && field?.matches("textarea, input") && field.value
    if (!reading && !writing) return open(request, undefined, true)
    if (reading && item && !request.line && request.path === item.path && (request.agent || "lead") === (item.agent || "lead") && initialMode(request) === item.mode) return
    offer = request
    update()
  }
  for (const kind of ["pointerdown", "wheel", "keydown"]) mount.addEventListener(kind, () => { touched = true }, {passive:true})

  async function open(request, expanded = history.state.wide, quiet = false) {
    if (quiet) return enter(request, expanded, quiet)
    opening++
    try {
      return await enter(request, expanded, quiet)
    } finally {
      opening--
    }
  }

  async function enter(request, expanded, quiet) {
    if (request?.run && request.run !== run) return
    save()
    let result
    // A folder link should reveal in the file manager without changing the
    // open document or the forward stack.
    if (request?.path && initialMode(request) !== "diff") {
      const token = ++version
      busy = true
      const file = {run, agent:request.agent, path:request.path, view:initialMode(request)}
      try {
        result = await invoke("view_load", {request:file})
        if (token !== version) return
        if (result.kind === "folder") {
          await invoke("view_reveal", {request:file, browser:false})
          return
        }
      } catch (reason) {
        result = {notice:String(reason)}
      } finally {
        if (token === version) {
          busy = false
          pane.removeAttribute("aria-busy")
        }
      }
      if (token !== version) return
    }
    if (!mount.contains(document.activeElement) && !quiet) {
      opener = document.activeElement === document.body ? null : document.activeElement
    }
    if (request || !current()) history.push(request || {})
    history.state.open = true
    history.state.wide = expanded
    if (quiet) offer = null
    touched = false
    update()
    if (!quiet) focus(mount)
    return load(false, result)
  }

  function fileRequest(item) {
    // A picture has no text diff, so a change to it shows the file.
    return {run, path:item.path, agent:item.agent, view:item.mode === "diff" && item.path && pictured(item.path) ? "render" : item.mode}
  }

  async function reveal(browser) {
    const token = version
    try {
      await invoke("view_reveal", {request:fileRequest(current()), browser})
    } catch (reason) {
      if (version === token) footer.replaceChildren(element("span", "viewer-status", String(reason)))
    }
  }

  function change(mode, file) {
    const item = current()
    if (file) {
      item.path = file.path
      item.agent = file.agent
      item.line = item.endLine = undefined
      item.listTop = list.scrollTop
    }
    item.mode = mode
    item.place = item.top = item.left = item.hunk = undefined
    item.zoom = false
    history.save()
    return load()
  }

  function toolbar(item, result) {
    const full = visibleText(item.path || "")
    name.textContent = result.title && visibleText(result.title) || (full ? basename(full) : (authorName(item.agent) || "Run") + " · Changes")
    name.title = full || name.textContent
    folder.hidden = !result.reveal
    folder.title = revealLabel + " · " + full
    modes.hidden = !full
    path.textContent = path.title = full
    path.setAttribute("aria-label", full)
    choices.replaceChildren()
    const wants = initialMode(item.request) === "diff" || item.mode === "diff"
    // Indented JSON reads the same either way, so it needs no second view.
    const plain = family(full) === "json" && !minified(result.text || "")
    const options = pictured(full) || result.kind === "binary" ? [] : wants || plain || !rendered(full)
      ? [["diff","Diff"],[item.mode === "render" ? "render" : "file","File"]] : [["render","Render"],["file","Source"]]
    for (const [mode, label] of options) {
      const option = button("viewer-mode", label, () => {
        if (mode !== item.mode) change(mode)
      })
      option.setAttribute("aria-pressed", mode === item.mode)
      choices.append(option)
    }
  }

  function files(item, groups, stats) {
    counts.clear()
    list.replaceChildren()
    const counted = group => Object.keys(group.files || {}).length
    groups = groups.filter(group => counted(group) || group.notice)
    // The document already shows a notice that is alone.
    list.hidden = groups.length < 2 && !groups.some(counted)
    if (list.hidden) return
    for (const {author, files = {}, notice} of groups) {
      const names = Object.keys(files)
      const header = element("div", "viewer-author")
      header.append(element("strong", "", authorName(author)))
      const identity = describe?.(author)
      if (identity?.family) header.dataset.family = identity.family
      const task = identity?.title || (author === item.request.agent && item.request.title)
      if (task) {
        const title = element("span", "viewer-task", "· " + task)
        title.title = task
        header.append(title)
      }
      if (names.length) header.append(element("span", "viewer-total", names.length + (names.length === 1 ? " file" : " files")))
      list.append(header)
      for (const path of names) {
        const selected = author === item.agent && path === item.path
        const node = button("viewer-file", "", () => {
          if (!selected) change("diff", {agent:author, path})
        })
        const kind = files[path] === "?" ? "A" : files[path]
        Object.assign(node.dataset, {agent:author, path, kind})
        node.title = visibleText(path)
        node.setAttribute("aria-pressed", selected)
        const totals = element("span", "viewer-counts")
        node.append(element("b", "", kind), element("span", "viewer-name", basename(path)), totals)
        list.append(node)
        if (!selected) counts.watch(node)
        else if (stats) changes(totals, stats)
      }
      if (notice) list.append(element("p", "code-notice", notice))
    }
    list.scrollTop = item.listTop || 0
  }

  async function load(live = false, result) {
    const item = current()
    const token = ++version
    busy = history.state.reading = true
    history.save()
    pane.setAttribute("aria-busy", "true")
    if (!live) {
      if (pane.contains(document.activeElement) || footer.contains(document.activeElement) || document.activeElement === folder) focus(pane)
      reader.clear()
      pane.append(element("p", "code-notice", "Reading…"))
      folder.hidden = true
    }
    let groups = []
    const diff = item.mode === "diff"
    try {
      if (diff) {
        if (run) groups = await invoke("code_files", {run, author:item.request.agent || null})
        if (token !== version) return
        if (!item.path) {
          const group = groups.find(g => Object.keys(g.files || {}).length)
          if (group) {
            item.agent = group.author
            item.path = Object.keys(group.files)[0]
          } else {
            result = {notice:groups.find(g => g.notice)?.notice || "No changes yet"}
          }
        } else if (!item.agent) item.agent = "lead"
      }
      result ??= await invoke("view_load", {request:fileRequest(item)})
      if (result.kind === "folder") result = {notice:"This path is a folder.", reveal:true}
    } catch (reason) {
      result = {notice:String(reason)}
    }
    if (token !== version) return
    const active = document.activeElement
    const inside = mount.contains(active)
    const mode = choices.contains(active)
    const selected = list.contains(active)
    if (live) Object.assign(item, reader.position(), {listTop:list.scrollTop})
    if (result.path) item.path = result.path
    if (result.agent) item.agent = result.agent
    viewing()
    toolbar(item, result)
    let stats
    try {
      stats = reader.display(item, result, live)
    } catch {
      reader.display(item, {notice:"Could not display this file."}, false)
    }
    files(item, groups, stats)
    if (inside && (!active.isConnected || active.closest("[hidden]"))) {
      const next = mode ? choices.querySelector('[aria-pressed="true"]') :
        selected ? list.querySelector('[aria-pressed="true"]') : null
      focus(next || pane)
    }
    busy = false
    pane.removeAttribute("aria-busy")
    settle()
    if (dirty) schedule()
  }

  function schedule() {
    dirty = true
    if (timer || busy) return
    timer = setTimeout(() => {
      timer = null
      if (busy || mount.hidden) return
      dirty = false
      load(true)
    }, 100)
  }

  function file(row, live) {
    if (row.run_id !== run || !Number.isSafeInteger(row.seq) || row.seq <= after ||
        !/^(lead|w\d+)$/.test(row.agent_id) || typeof row.path !== "string") return
    after = row.seq
    if (!live) return
    if (row.agent_id === "lead") edits.change(row.path)
    if (mount.hidden) return
    if (affects(current(), row)) schedule()
  }

  // What changed while the connection was gone comes back as history, so read what is on screen again.
  function refresh() {
    edits.change()
    if (!mount.hidden) schedule()
  }

  mount.addEventListener("keydown", event => {
    if (event.key !== "Escape" || event.isComposing || event.defaultPrevented || document.querySelector("dialog[open]")) return
    event.preventDefault()
    event.stopPropagation()
    close()
  }, true)
  document.addEventListener("fern-view", ({detail}) => detail.from === "lead" ? suggest(detail) : open(detail))
  return {open, toggle:() => mount.hidden ? offer ? accept() : open() : close(), wide, close, reset, file, refresh}
}
