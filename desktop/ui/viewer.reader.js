import {button, edits, element, newestHunk, parseDiff, renderDiff, renderFile} from "./diff.js"
import {renderMarkdown, viewerLink} from "./markdown.js"

const languages = {
  ts:"TypeScript", tsx:"TypeScript", js:"JavaScript", mjs:"JavaScript", jsx:"JavaScript",
  rs:"Rust", py:"Python", rb:"Ruby", go:"Go", md:"Markdown", markdown:"Markdown",
  sh:"Shell", htm:"HTML", toml:"TOML", cpp:"C++", json:"JSON", jpg:"JPEG", webp:"WebP"
}
const count = (n, what) => n + " " + what + (n === 1 ? "" : "s")
const language = (path = "") => {
  const ext = path.split("/").at(-1).split(".").slice(1).at(-1)?.toLowerCase()
  return languages[ext] || ext?.toUpperCase() || "Text"
}

// Parse in an inert template. A render can style itself, but cannot navigate
// the frame, fetch assets, submit forms, or run code.
function frame(text, title) {
  const template = element("template", "")
  template.innerHTML = text
  for (const node of template.content.querySelectorAll("script, meta, link, base, iframe, object, embed")) node.remove()
  for (const node of template.content.querySelectorAll("a, area")) {
    node.removeAttribute("href")
    node.removeAttribute("xlink:href")
  }
  const iframe = element("iframe", "viewer-frame")
  iframe.setAttribute("sandbox", "")
  iframe.title = title
  iframe.tabIndex = -1
  // The first layer yields to every rule of the page itself.
  const wrap = "<style>@layer{pre{white-space:pre-wrap;overflow-wrap:break-word}}</style>"
  iframe.srcdoc = '<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:; base-uri \'none\'; form-action \'none\'">' + wrap + template.innerHTML
  return iframe
}

// A place is a line and an offset into it, so it survives another width and new
// text above. Scale the offset when the line wraps to a different height.
const into = ({px, tall}, now) => px > 0 && tall ? px * now / tall : px

// Every row of a diff or block of Markdown is in the document, so ask the layout.
function drawn(pane, groups) {
  const top = nodes => {
    let from = 0, to = nodes.length - 1
    while (from < to) {
      const middle = from + to >> 1, node = nodes[middle]
      if (node.offsetTop + node.offsetHeight > pane.scrollTop) to = middle
      else from = middle + 1
    }
    return from
  }
  const near = (nodes, i) => nodes[Math.min(i, nodes.length - 1)]
  return {
    place() {
      const group = top(groups), rows = groups[group]?.children || [], row = top(rows)
      return rows[row] && {group, row, px:pane.scrollTop - rows[row].offsetTop, tall:rows[row].offsetHeight}
    },
    show(place) {
      const row = near(near(groups, place.group)?.children || [], place.row)
      if (row) pane.scrollTop = row.offsetTop + into(place, row.offsetHeight)
    }
  }
}

function source(pane, item, text, status, save) {
  const lines = text.split(/\r?\n/)
  if (lines.at(-1) === "") lines.pop()
  const clamp = n => Math.max(1, Math.min(n, lines.length))
  let anchor = item.line && clamp(item.line), cursor = anchor || 1
  if (anchor) {
    item.line = clamp(anchor)
    item.endLine = clamp(item.endLine || item.line)
  }
  // Two MiB of short lines can easily exceed a million DOM rows. Draw this many
  // pixels on both sides of the viewport and stand in for the rest with padding.
  const reach = lines.length > 2000 ? 15000 : Infinity
  // The height of every line, estimated from its length until it is drawn.
  const tall = new Float64Array(lines.length)
  let body, width, first = 0, last = 0, above = 0
  const sum = (from, to) => {
    let total = 0
    while (from < to) total += tall[from++]
    return total
  }
  function rows(from, to) {
    const block = renderFile(item.path, lines.slice(from, to), null, from)
    block.style.setProperty("--digits", Math.max(2, String(lines.length).length) + "ch")
    return block
  }
  function mark() {
    const {line, endLine} = item
    for (const row of body.children) {
      const n = +row.dataset.line
      row.classList.toggle("at-line", n >= line && n <= endLine)
      const number = row.firstElementChild
      number.tabIndex = n === cursor ? 0 : -1
      number.removeAttribute("aria-hidden")
      number.setAttribute("role", "button")
      number.setAttribute("aria-label", "Mark line " + n)
    }
    status.textContent = !line ? count(lines.length, "line") : line === endLine ? "Line " + line : "Lines " + line + " to " + endLine
  }
  function estimate() {
    width = pane.clientWidth
    if (reach === Infinity) return
    const probe = rows(0, 1), code = probe.querySelector(".source-text"), range = document.createRange()
    code.textContent = "0"
    pane.append(probe)
    range.selectNodeContents(code)
    const {paddingLeft, paddingRight} = getComputedStyle(code)
    const room = code.clientWidth - parseFloat(paddingLeft) - parseFloat(paddingRight)
    const columns = Math.max(1, Math.floor(room / range.getBoundingClientRect().width))
    const height = probe.firstElementChild.offsetHeight
    probe.remove()
    lines.forEach((line, i) => { tall[i] = height * Math.max(1, Math.ceil(line.length / columns)) })
  }
  function measure() {
    let i = first
    for (const row of body.children) tall[i++] = row.getBoundingClientRect().height
    above = sum(0, first)
    body.style.paddingBlock = above + "px " + sum(last, lines.length) + "px"
  }
  function draw({row, px}) {
    const selection = selectionIn(pane), focused = body?.contains(document.activeElement)
    let left = reach
    for (first = row; first > 0 && left > 0;) left -= tall[--first]
    // Syntax colors start afresh here, so start at the same lines every time.
    first -= first % 500
    left = reach + px
    for (last = row; last < lines.length && left > 0;) left -= tall[last++]
    // Keep a text selection that has scrolled away, up to a sensible size.
    if (selection) {
      const from = Math.min(first, ...selection.lines.map(n => n - 1)), to = Math.max(last, ...selection.lines)
      if (to - from <= 5000) [first, last] = [from, to]
    }
    body = rows(first, last)
    pane.replaceChildren(body)
    mark()
    selection?.restore()
    if (focused) (body.querySelector('[tabindex="0"]') || pane).focus({preventScroll:true})
  }
  function covers({row, px}) {
    return (!first || sum(first, row) + px > reach / 3) && (last === lines.length || sum(row, last) - px > reach / 3)
  }
  function show(place) {
    const at = {row:Math.min(place.row, Math.max(0, lines.length - 1))}
    const settle = () => {
      measure()
      at.px = into(place, tall[at.row])
    }
    if (width !== pane.clientWidth) {
      estimate()
      if (body) settle()
    }
    at.px ??= into(place, tall[at.row])
    if (!body || !covers(at)) {
      draw(at)
      settle()
    }
    pane.scrollTop = body.offsetTop + sum(0, at.row) + at.px
  }
  function place() {
    const y = pane.scrollTop - body.offsetTop
    let [row, top] = y < above ? [0, 0] : [first, above]
    while (row < lines.length - 1 && top + tall[row] <= y) top += tall[row++]
    return {row, px:y - top, tall:tall[row]}
  }
  function select(n, extend) {
    const at = place()
    cursor = n
    if (!extend || !anchor) anchor = n
    item.line = Math.min(anchor, n)
    item.endLine = Math.max(anchor, n)
    mark()
    // A marked line can change the padding of the pane.
    show(at)
    save()
  }
  if (!item.place) {
    const start = {row:(item.line || 1) - 1, px:0}
    show(start)
    // Center a range unless it already fits on the first screen.
    if (item.line && body.offsetTop + sum(0, item.endLine) > pane.clientHeight) {
      start.px = Math.min(0, (sum(start.row, item.endLine) - pane.clientHeight) / 2)
      item.place = start
    } else item.place = {row:0, px:-body.offsetTop}
  }
  pane.onclick = event => {
    const number = event.target.closest(".line-numbers")
    if (number) select(+number.parentElement.dataset.line, event.shiftKey)
  }
  pane.onkeydown = event => {
    const number = event.target.closest(".line-numbers")
    if (!number) return
    const step = {ArrowDown:1, ArrowUp:-1, Enter:0, " ":0}[event.key]
    if (step == null) return
    event.preventDefault()
    select(clamp(+number.parentElement.dataset.line + step), event.shiftKey)
    body.querySelector('[tabindex="0"]')?.focus()
  }
  return {place, show, covers}
}

// Table cells break between words. Let a long path or hash break anywhere, so
// that it never makes a table scroll on its own.
function breakLongWords(article) {
  for (const cell of article.querySelectorAll("th, td")) {
    const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT), texts = []
    while (walker.nextNode()) texts.push(walker.currentNode)
    for (const text of texts) {
      const parts = text.data.split(/(\S{21,})/)
      if (parts.length === 1) continue
      text.replaceWith(...parts.map((part, i) => i % 2 ? element("span", "long-word", part) : part))
    }
  }
}

function picture(pane, item, result, status, save) {
  const {top, left} = item
  const image = element("img", "viewer-image")
  image.alt = result.title
  const action = button("viewer-zoom", "", () => {
    item.zoom = !item.zoom
    zoom()
    action.focus({preventScroll:true})
    save()
  })
  function zoom() {
    image.classList.toggle("actual", !!item.zoom)
    action.textContent = item.zoom ? "Fit to window" : "Actual size"
    image.title = action.textContent
  }
  image.onload = () => {
    status.textContent = language(item.path) + " · " + image.naturalWidth + " × " + image.naturalHeight
    status.after(action)
    zoom()
    if (item.zoom) pane.scrollTo(left || 0, top || 0)
  }
  image.onerror = () => {
    image.replaceWith(element("p", "code-notice", "Could not display this image."))
  }
  image.onclick = action.onclick
  pane.classList.add("art")
  pane.append(image)
  image.src = result.data
  return () => { image.onload = image.onerror = null }
}

// A native text selection is separate from the marked line range. Keep its
// endpoints in unchanged lines even when highlighting rebuilds their spans.
function selectionIn(pane) {
  const selection = getSelection()
  if (!selection || selection.isCollapsed || !pane.contains(selection.anchorNode) || !pane.contains(selection.focusNode)) return
  function endpoint(node, offset) {
    const text = (node.nodeType === Node.TEXT_NODE ? node.parentElement : node).closest(".source-text")
    if (!text) return
    const {line, side} = text.parentElement.dataset
    const range = document.createRange()
    range.selectNodeContents(text)
    range.setEnd(node, offset)
    const left = range.toString().length
    return {line:+line, find() {
      const column = side ? '[data-side="' + side + '"]' : ""
      const next = pane.querySelector('[data-line="' + line + '"]' + column + ' .source-text')
      if (!next || next.textContent !== text.textContent) return
      let rest = left
      const walker = document.createTreeWalker(next, NodeFilter.SHOW_TEXT)
      while (walker.nextNode()) {
        if (rest <= walker.currentNode.length) return [walker.currentNode, rest]
        rest -= walker.currentNode.length
      }
    }}
  }
  const anchor = endpoint(selection.anchorNode, selection.anchorOffset)
  const focus = endpoint(selection.focusNode, selection.focusOffset)
  if (!anchor || !focus) return
  return {
    lines: [anchor.line, focus.line],
    restore() {
      const start = anchor.find(), end = focus.find()
      if (start && end) selection.setBaseAndExtent(...start, ...end)
    }
  }
}

export function createDocument(pane, footer, {save, open, browser}) {
  let hunks, dispose, view, place, width, settled
  function show(next) {
    if (next) view.show(next)
    place = next || view.place()
    width = pane.clientWidth
    settled = pane.scrollTop
  }
  // Only scrolling moves the remembered place. A new width does not, so the same
  // line stays in view however often the pane is resized.
  function track() {
    if (!view || pane.clientWidth !== width || pane.scrollTop === settled) return
    const end = pane.scrollTop + pane.clientHeight >= pane.scrollHeight - 1
    show()
    if (!view.covers || view.covers(place)) return
    show(place)
    // Lines drawn just now may be taller than estimated. Stay at the very end.
    if (end) {
      pane.scrollTop = pane.scrollHeight
      show()
    }
  }
  function position() {
    track()
    return view ? {place} : {top:pane.scrollTop, left:pane.scrollLeft}
  }
  pane.addEventListener("scroll", track)
  new ResizeObserver(() => {
    if (view && pane.clientWidth && pane.clientWidth !== width) show(place)
  }).observe(pane)
  function clear() {
    dispose?.()
    pane.onclick = pane.onkeydown = dispose = hunks = view = null
    pane.className = "viewer-document"
    pane.replaceChildren()
    footer.replaceChildren()
  }
  function display(item, result, live) {
    const selection = live ? selectionIn(pane) : null
    const stats = render(item, result, live)
    selection?.restore()
    return stats
  }
  function render(item, result, live) {
    const previous = live && hunks
    clear()
    const status = element("span", "viewer-status")
    footer.append(element("span", "viewer-language", language(item.path)), status)
    pane.setAttribute("aria-label", result.path || item.path || "Document")
    if (result.notice) {
      pane.append(element("p", "code-notice", result.notice))
      if (!item.path) footer.replaceChildren()
      return
    }
    pane.scrollTo(0, 0)
    if (result.kind === "diff") {
      hunks = parseDiff(result.text)
      const fresh = previous && newestHunk(previous, hunks)
      const {body, plus, minus} = renderDiff(item.path, hunks, fresh, false)
      pane.append(body)
      status.textContent = count(hunks.length, "hunk")
      const seen = previous?.[item.place?.group]
      if (seen) {
        const before = edits(seen)
        const same = hunks.findIndex(hunk => edits(hunk) === before)
        if (same >= 0) item.place = {...item.place, group:same}
      }
      if (!item.place) {
        const target = item.hunk == null && item.line
          ? body.querySelector('[data-line="' + Number(item.line) + '"]')?.parentElement
          : body.children[item.hunk]
        if (target) item.place = {group:[...body.children].indexOf(target), row:0, px:0}
      }
      view = drawn(pane, body.children)
      show(item.place)
      return {plus, minus}
    }
    if (result.kind === "markdown") {
      const article = element("article", "assistant viewer-markdown")
      article.addEventListener("fern-link", ({detail:{href}}) => {
        const link = viewerLink(href, item.path)
        if (link) open({...link, agent:item.agent})
      })
      renderMarkdown(article, result.text)
      breakLongWords(article)
      pane.append(article)
      view = drawn(pane, [article])
      show(item.place)
    } else if (result.kind === "html") {
      pane.classList.add("html")
      const preview = frame(result.text, result.title)
      pane.append(preview)
      // A sandboxed document cannot forward Escape to its parent.
      const stay = () => requestAnimationFrame(() => {
        if (document.activeElement === preview) pane.focus({preventScroll:true})
      })
      window.addEventListener("blur", stay)
      dispose = () => window.removeEventListener("blur", stay)
      footer.append(button("viewer-browser", "Open in browser", browser))
    } else if (result.kind === "image") {
      footer.replaceChildren(status)
      dispose = picture(pane, item, result, status, save)
    } else {
      view = source(pane, item, result.text, status, save)
      show(item.place)
    }
  }
  return {display, clear, position}
}
