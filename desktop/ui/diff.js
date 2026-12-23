// Git supplies the patch. Keep old and new coordinates separate so a removed
// line can open the exact original, even when the whole file has gone away.
import {fileSyntax, paintLine} from "./highlight.js"

export function parseDiff(patch) {
  const hunks = []
  let hunk, before, after, oldLeft, newLeft
  for (const raw of patch.split(/\r?\n/)) {
    const range = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(raw)
    if (range) {
      before = Number(range[1])
      after = Number(range[3])
      oldLeft = Number(range[2] ?? 1)
      newLeft = Number(range[4] ?? 1)
      hunk = {header: raw, rows: []}
      hunks.push(hunk)
      continue
    }
    if (!hunk) continue
    // Git can omit the leading context space on blank lines.
    const sign = raw[0] ?? (oldLeft && newLeft ? " " : "")
    if (sign === "\\") {
      hunk.rows.push({sign, text: raw})
      continue
    }
    if (!sign || !" +-".includes(sign) || !(oldLeft || newLeft)) continue
    const row = {sign, text: raw.slice(1)}
    if (sign !== "+") {
      row.before = before++
      oldLeft--
    }
    if (sign !== "-") {
      row.after = after++
      newLeft--
    }
    hunk.rows.push(row)
  }
  return hunks
}

// An earlier insertion can move every subsequent header without changing its edit.
export const edits = hunk => hunk.rows.filter(row => row.sign !== " ").map(row => row.sign + row.text).join("\n")

export function newestHunk(previous, next) {
  const seen = new Set(previous.map(edits))
  return next.findLast(hunk => !seen.has(edits(hunk)))
}

export function element(tag, cls, text = "") {
  const node = document.createElement(tag)
  node.className = cls
  node.textContent = text
  return node
}

export function button(cls, label, action) {
  const node = element("button", cls, label)
  node.type = "button"
  node.onclick = action
  return node
}

export const visibleText = text => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "�")

function sourceLine({sign, before, after, text}, state) {
  const row = element("div", "source-line")
  const numbers = element("span", "line-numbers")
  numbers.setAttribute("aria-hidden", "true")
  if (sign) numbers.append(element("span", "old-number", before ?? ""))
  numbers.append(element("span", "new-number", after ?? ""))
  if (sign) numbers.append(element("span", "line-sign", sign))
  const code = element("span", "source-text")
  const next = paintLine(code, visibleText(text), state)
  row.append(numbers, code)
  return {row, next}
}

export function renderDiff(path, hunks, latest, interactive = true) {
  const body = element("div", "source-body")
  let plus = 0, minus = 0, digits = 2, first = true
  // The first line can name the language of a script without an extension.
  const [top] = hunks[0]?.rows ?? [], syntax = fileSyntax(path, (top?.before ?? top?.after) === 1 ? top.text : "")
  for (const hunk of hunks) {
    const block = element("div", "source-hunk")
    block.append(element("div", "hunk-head", visibleText(hunk.header)))
    if (hunk === latest) {
      block.classList.add("fresh")
      setTimeout(() => block.classList.remove("fresh"), 1800)
    }
    let left = syntax, right = left
    for (const entry of hunk.rows) {
      const {before, after, sign} = entry
      if (sign === "\\") {
        block.append(element("div", "line-note", visibleText(entry.text)))
        continue
      }
      const removed = sign === "-"
      const {row, next} = sourceLine(entry, removed ? left : right)
      if (before != null) left = next
      if (after != null) right = next
      if (removed) minus++
      if (sign === "+") plus++
      digits = Math.max(digits, String(before ?? "").length, String(after ?? "").length)
      row.dataset.sign = sign
      row.dataset.side = removed ? "base" : "file"
      row.dataset.line = String(after ?? before)
      block.append(row)
      if (!interactive) continue
      row.title = (removed ? "Open original line " : "Open line ") + row.dataset.line
      row.setAttribute("role", "button")
      const change = removed ? "Removed" : sign === "+" ? "Added" : "Unchanged"
      row.setAttribute("aria-label", change + ". " + row.title + " " + visibleText(entry.text))
      row.tabIndex = first ? 0 : -1
      first = false
    }
    body.append(block)
  }
  body.style.setProperty("--digits", digits + "ch")
  return {body, plus, minus}
}

export function renderFile(path, source, line, start = 0, state = fileSyntax(path, Array.isArray(source) ? source[0] : source)) {
  const body = element("div", "source-body full-file")
  const lines = Array.isArray(source) ? source : source.split(/\r?\n/)
  if (!Array.isArray(source) && lines.at(-1) === "") lines.pop()
  body.style.setProperty("--digits", Math.max(2, String(lines.length).length) + "ch")
  lines.forEach((text, i) => {
    const number = start + i + 1
    const {row, next} = sourceLine({text, after:number}, state)
    if (Array.isArray(source)) row.dataset.line = String(number)
    state = next
    if (number === line) row.classList.add("at-line")
    body.append(row)
  })
  return body
}

// Both the Code view and expanded edit calls use this read-only viewer.
export function createReader(invoke, onOpen) {
  const node = element("div", "source-reader"), head = element("div", "source-head")
  const title = element("span", "source-path"), stats = element("span", "source-stats")
  const back = button("source-back", "← Diff", () => load("diff"))
  const scroll = element("div", "source-scroll")
  scroll.tabIndex = 0
  scroll.setAttribute("role", "region")
  head.append(back, title, stats)
  if (onOpen) head.append(button("source-open", "Open", () => {
    const top = scroll.getBoundingClientRect().top
    const hunk = [...scroll.querySelectorAll(".source-hunk")].findIndex(node => node.getBoundingClientRect().bottom > top)
    onOpen(side === "file" ? {view:"file", line} : {view:"diff", hunk:hunk < 0 ? position?.hunk : hunk})
  }))
  node.append(head, scroll)
  let file, side, line, request = 0, content, hunks, position
  const lines = () => [...scroll.querySelectorAll("[data-line]")]
  function restoreFocus(at) {
    const row = lines().find(row => row.dataset.side === at.side && row.dataset.line === at.line)
    if (row) {
      scroll.querySelector('[data-line][tabindex="0"]').tabIndex = -1
      row.tabIndex = 0
    }
    return row || scroll
  }

  async function load(view, at, live = false) {
    const token = ++request, same = view === side
    const returning = view === "diff" && side && !same
    side = view
    line = at
    const diff = view === "diff"
    back.hidden = diff
    if (!same) {
      content = null
      scroll.replaceChildren(element("p", "code-notice", "Reading…"))
      stats.textContent = ""
    }
    const {path} = file
    title.textContent = title.title = visibleText(path)
    scroll.setAttribute("aria-label", (diff ? "Changes to " : "Contents of ") + title.textContent)
    try {
      const text = await invoke("code_preview", {...file, side: view})
      if (token !== request || content === text) return
      content = text
      const focused = scroll.contains(document.activeElement) && document.activeElement.dataset
      const top = scroll.scrollTop, left = scroll.scrollLeft
      if (diff) {
        const next = parseDiff(text)
        const {body, plus, minus} = renderDiff(path, next, live && newestHunk(hunks, next))
        hunks = next
        stats.replaceChildren(element("span", "plus", "+" + plus), element("span", "minus", "−" + minus))
        scroll.replaceChildren(body)
        if (returning && position) {
          scroll.scrollTo(position.left, position.top)
          restoreFocus(position).focus({preventScroll:true})
        } else if (same) {
          scroll.scrollTo(left, top)
          if (focused) restoreFocus(focused).focus({preventScroll:true})
        } else scroll.scrollTo(0, 0)
      } else {
        stats.textContent = (view === "base" ? "Original" : "Read only") + " · " + at
        scroll.replaceChildren(renderFile(path, text, at))
        if (same) scroll.scrollTo(left, top)
        else {
          const row = scroll.querySelector(".at-line")
          scroll.scrollTo(0, row ? row.offsetTop - (scroll.clientHeight - row.offsetHeight) / 2 : 0)
          back.focus({preventScroll:true})
        }
      }
    } catch (reason) {
      if (token !== request) return
      content = null
      stats.textContent = ""
      scroll.replaceChildren(element("p", "code-notice", String(reason)))
    }
  }

  function open(row) {
    const hunk = [...scroll.querySelectorAll(".source-hunk")].indexOf(row.parentElement)
    position = {...row.dataset, hunk, top:scroll.scrollTop, left:scroll.scrollLeft}
    return load(position.side, Number(position.line))
  }
  scroll.onclick = event => {
    const row = event.target.closest("[data-line]")
    if (row && getSelection().isCollapsed) open(row)
  }
  scroll.onkeydown = event => {
    const row = event.target.closest("[data-line]")
    if (!row) return
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault()
      open(row)
    } else if (["ArrowUp", "ArrowDown"].includes(event.key)) {
      event.preventDefault()
      const all = lines(), next = all[all.indexOf(row) + (event.key === "ArrowUp" ? -1 : 1)]
      if (next) {
        row.tabIndex = -1
        next.tabIndex = 0
        next.focus()
      }
    }
  }
  return {
    node,
    show(next, live = false) {
      file = next
      hunks = []
      side = position = null
      return load("diff", null, live)
    },
    refresh: (live = true) => load(side, line, live),
    clear() {
      request++
      file = content = hunks = position = side = null
      scroll.replaceChildren()
    }
  }
}
