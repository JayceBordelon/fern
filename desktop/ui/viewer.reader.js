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
  iframe.srcdoc = '<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:; base-uri \'none\'; form-action \'none\'">' + template.innerHTML
  return iframe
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
  let body, start, height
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
  // Two MiB of short lines can easily exceed a million DOM rows. Keep a
  // window around the viewport with the same line height above and below.
  function draw() {
    const size = parseInt(getComputedStyle(pane).getPropertyValue("--row-height"))
    const first = Math.max(0, Math.floor(pane.scrollTop / size / 500) * 500 - 500)
    if (first === start && height === size) return
    height = size
    start = first
    const end = Math.min(lines.length, start + 2000)
    body = renderFile(item.path, lines.slice(start, end), null, start)
    body.style.setProperty("--digits", Math.max(2, String(lines.length).length) + "ch")
    body.style.paddingBlock = start * height + "px " + (lines.length - end) * height + "px"
    pane.replaceChildren(body)
    mark()
  }
  function select(n, extend) {
    cursor = n
    if (!extend || !anchor) anchor = n
    item.line = Math.min(anchor, n)
    item.endLine = Math.max(anchor, n)
    mark()
    save()
  }
  draw()
  if (item.top != null) {
    pane.scrollTo(item.left, item.top)
    if (lines.length > 2000) draw()
  } else if (item.line && item.endLine * height > pane.clientHeight - body.offsetTop) {
    pane.scrollTop = (item.line - 1) * height - Math.max(0, (pane.clientHeight - (item.endLine - item.line + 1) * height) / 2)
    draw()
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
  if (lines.length > 2000) {
    pane.addEventListener("scroll", draw)
    const observer = new ResizeObserver(draw)
    observer.observe(pane)
    return () => {
      pane.removeEventListener("scroll", draw)
      observer.disconnect()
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
    let left = range.toString().length
    return () => {
      const column = side ? '[data-side="' + side + '"]' : ""
      const next = pane.querySelector('[data-line="' + line + '"]' + column + ' .source-text')
      if (!next || next.textContent !== text.textContent) return
      const walker = document.createTreeWalker(next, NodeFilter.SHOW_TEXT)
      while (walker.nextNode()) {
        if (left <= walker.currentNode.length) return [walker.currentNode, left]
        left -= walker.currentNode.length
      }
    }
  }
  const anchor = endpoint(selection.anchorNode, selection.anchorOffset)
  const focus = endpoint(selection.focusNode, selection.focusOffset)
  return () => {
    const start = anchor?.(), end = focus?.()
    if (start && end) selection.setBaseAndExtent(...start, ...end)
  }
}

export function createDocument(pane, footer, {save, open, browser}) {
  let hunks, dispose
  function clear() {
    dispose?.()
    pane.onclick = pane.onkeydown = dispose = hunks = null
    pane.className = "viewer-document"
    pane.replaceChildren()
    footer.replaceChildren()
  }
  function display(item, result, live) {
    const restore = live ? selectionIn(pane) : null
    const stats = render(item, result, live)
    restore?.()
    return stats
  }
  function render(item, result, live) {
    const previous = live && hunks
    const blocks = previous && [...pane.querySelectorAll(".source-hunk")]
    const index = blocks && blocks.findIndex(block => block.offsetTop + block.offsetHeight > pane.scrollTop)
    const offset = blocks?.[index]?.offsetTop - pane.scrollTop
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
      const next = [...body.children]
      if (previous?.[index]) {
        const before = edits(previous[index])
        const same = hunks.findIndex(hunk => edits(hunk) === before)
        if (same >= 0) item.top = next[same].offsetTop - offset
      }
      if (item.top == null) {
        const target = item.hunk == null && item.line
          ? body.querySelector('[data-line="' + Number(item.line) + '"]')?.parentElement
          : next[item.hunk]
        if (target) pane.scrollTop = target.offsetTop
      } else pane.scrollTo(item.left, item.top)
      return {plus, minus}
    }
    if (result.kind === "markdown") {
      const article = element("article", "assistant viewer-markdown")
      article.addEventListener("fern-link", ({detail:{href}}) => {
        const link = viewerLink(href, item.path)
        if (link) open({...link, agent:item.agent})
      })
      renderMarkdown(article, result.text)
      pane.append(article)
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
      dispose = source(pane, item, result.text, status, save)
    }
    if (item.top != null) pane.scrollTo(item.left, item.top)
  }
  return {display, clear}
}
