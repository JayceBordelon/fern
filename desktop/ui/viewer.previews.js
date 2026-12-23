// Previews for files that are not plain text. Every value from a file enters the page as text,
// or as the source of an image, a player or a frame that cannot run anything.
import {button, element, visibleText} from "./diff.js"
import {highlight} from "./highlight.js"
import {renderMarkdown} from "./markdown.js"
import {cleanTerminal} from "./outputs.js"
import {bytes} from "./viewer.types.js"

const cellLimit = 30000, rowLimit = 2000, columnLimit = 100, textLimit = 20000
const whole = n => n.toLocaleString("en-US")
const count = (n, what) => whole(n) + " " + what + (n === 1 ? "" : "s")
const clip = (text, limit) => text.length > limit ? text.slice(0, limit) + "…" : text
const decode = text => Uint8Array.from(atob(text), c => c.charCodeAt(0))

// Quotes can hold separators and line breaks. Rows past the limit are counted and dropped.
export function parseTable(text, tabs) {
  const [head] = text.split("\n", 1)
  const mark = tabs ? "\t" : [",", ";", "\t", "|"].reduce((a, b) => head.split(b).length > head.split(a).length ? b : a)
  const rows = []
  let row = [], total = 0, cell = "", at = 0
  const end = () => {
    row.push(cell)
    cell = ""
  }
  const close = () => {
    end()
    if (rows.length < rowLimit) rows.push(row)
    total++
    row = []
  }
  while (at < text.length) {
    if (text[at] === '"' && !cell) {
      let from = ++at, stop
      while ((stop = text.indexOf('"', at)) >= 0 && text[stop + 1] === '"') at = stop + 2
      if (stop < 0) stop = text.length
      cell = text.slice(from, stop).replaceAll('""', '"')
      at = stop + 1
      continue
    }
    const char = text[at]
    if (char === mark) end()
    else if (char === "\n") close()
    else if (char !== "\r") {
      let to = at + 1
      while (to < text.length && text[to] !== mark && text[to] !== "\n" && text[to] !== "\r") to++
      cell += text.slice(at, to)
      at = to
      continue
    }
    at++
  }
  if (cell || row.length) close()
  return {rows, total}
}

function table({pane, item, result, status}) {
  const {rows, total} = result.rows ? result : parseTable(result.text, /\.tsv$/i.test(item.path))
  if (!rows.length) {
    pane.append(element("p", "code-notice", "This table is empty."))
    return
  }
  const widest = rows.reduce((most, row) => Math.max(most, row.length), 0), columns = Math.min(columnLimit, widest)
  const shown = rows.slice(0, Math.max(1, Math.floor(cellLimit / columns)))
  const grid = element("table", "viewer-table"), body = element("tbody", "")
  shown.forEach((row, i) => {
    const line = element("tr", "")
    line.append(element("th", "", i ? whole(i) : ""))
    for (let n = 0; n < columns; n++) {
      const text = clip(visibleText(row[n] ?? ""), 500)
      line.append(element(i ? "td" : "th", i && /^\s*[-+]?[$€£]?\d[\d.,]*\s*%?$/.test(text) ? "number" : "", text))
    }
    if (i) body.append(line)
    else {
      const head = element("thead", "")
      head.append(line)
      grid.append(head)
    }
  })
  grid.append(body)
  pane.classList.add("flush")
  pane.append(grid)
  const size = count(total - 1, "row") + " × " + count(widest, "column")
  status.textContent = shown.length < total || columns < widest || result.clipped
    ? "First " + count(shown.length - 1, "row") + " of " + (result.clipped ? "more than " : "") + size : size
}

const joined = value => Array.isArray(value) ? value.join("") : typeof value === "string" ? value : ""

function output(data) {
  const block = element("div", "notebook-output")
  function plain(value) {
    const text = element("pre", "", clip(visibleText(cleanTerminal(value)), textLimit))
    // Long output scrolls inside its cell, so the keyboard has to reach it.
    text.tabIndex = 0
    text.setAttribute("role", "region")
    text.setAttribute("aria-label", "Cell output")
    block.append(text)
  }
  if (data.output_type === "error") {
    block.classList.add("failed")
    const trace = joined((data.traceback || []).map(line => line + "\n"))
    plain(trace || data.ename + ": " + data.evalue)
    return block
  }
  if (data.output_type === "stream") {
    plain(joined(data.text))
    return block
  }
  const rich = data.data || {}
  for (const type of ["image/png", "image/jpeg", "image/gif"]) {
    const picture = joined(rich[type]).replace(/\s/g, "")
    if (!/^[A-Za-z\d+/]+=*$/.test(picture)) continue
    const image = element("img", "")
    image.alt = "Output"
    image.src = "data:" + type + ";base64," + picture
    block.append(image)
    return block
  }
  const text = joined(rich["text/plain"])
  if (text) plain(text)
  else if (Object.keys(rich).length) block.append(element("p", "notebook-note", "Interactive output. It runs only in a notebook."))
  return block
}

function notebook({pane, item, result, status, follow}) {
  let book
  try {
    book = JSON.parse(result.text)
  } catch { /* Handled below with other damaged notebooks. */ }
  const cells = book?.cells ?? book?.worksheets?.[0]?.cells
  if (!Array.isArray(cells)) {
    pane.append(element("p", "code-notice", "This notebook is damaged. Open its source instead."))
    return
  }
  const language = String(book.metadata?.kernelspec?.language || book.metadata?.language_info?.name || "python")
  const page = element("div", "viewer-notebook")
  for (const cell of cells.slice(0, 400)) {
    if (!cell || typeof cell !== "object") continue
    const text = visibleText(joined(cell.source ?? cell.input))
    const row = element("section", "notebook-cell")
    if (cell.cell_type === "markdown") {
      const article = element("article", "assistant viewer-markdown")
      follow(article)
      renderMarkdown(article, text)
      row.append(article)
    } else if (text || cell.outputs?.length) {
      const code = element("pre", "notebook-code")
      if (cell.cell_type === "code") highlight(code, language, text)
      else code.textContent = text
      row.append(element("span", "notebook-count", Number.isInteger(cell.execution_count) ? "[" + cell.execution_count + "]" : ""), code)
      for (const data of Array.isArray(cell.outputs) ? cell.outputs.slice(0, 50) : []) if (data && typeof data === "object") row.append(output(data))
    }
    page.append(row)
  }
  pane.append(page)
  status.textContent = count(cells.length, "cell") + (cells.length > 400 ? ", first 400 shown" : "")
  return () => page.remove()
}

function hex(text, across) {
  const data = decode(text), rows = []
  for (let at = 0; at < data.length; at += across) {
    const row = [...data.slice(at, at + across)]
    const cells = row.map(byte => byte.toString(16).padStart(2, "0")).join(" ")
    rows.push(at.toString(16).padStart(4, "0") + "  " + cells.padEnd(across * 3 - 1) + "  " + row.map(byte => byte > 31 && byte < 127 ? String.fromCharCode(byte) : "·").join(""))
  }
  return rows.join("\n")
}

function card({pane, result, status}, notice = result.notice) {
  const box = element("div", "viewer-card")
  box.append(element("strong", "", result.type), element("span", "", bytes(result.size)))
  if (notice) box.append(element("p", "", notice))
  if (result.hex) {
    const dump = element("pre", "", hex(result.hex, pane.clientWidth > 620 ? 16 : 8))
    dump.setAttribute("aria-label", "First bytes")
    box.append(dump)
  }
  pane.className = "viewer-document"
  pane.replaceChildren(box)
  status.textContent = bytes(result.size)
}

const unsupported = "This window cannot show the file. It may be damaged or use an unsupported format."

export function picture({pane, item, result, status, save, label}) {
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
    status.textContent = label + " · " + image.naturalWidth + " × " + image.naturalHeight
    status.after(action)
    zoom()
    if (item.zoom) pane.scrollTo(left || 0, top || 0)
  }
  image.onerror = () => card({pane, result, status}, unsupported)
  image.onclick = action.onclick
  pane.classList.add("art")
  pane.append(image)
  image.src = result.data
  return () => { image.onload = image.onerror = null }
}

function player(context) {
  const {pane, result, status, label} = context
  const media = element(result.kind, "viewer-media")
  media.controls = true
  media.preload = "metadata"
  media.setAttribute("aria-label", result.title)
  media.onloadedmetadata = () => {
    const seconds = Math.round(media.duration), length = Number.isFinite(seconds) ? " · " + Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0") : ""
    status.textContent = label + length + (media.videoWidth ? " · " + media.videoWidth + " × " + media.videoHeight : "")
  }
  media.onerror = () => card(context, unsupported)
  pane.classList.add("art")
  pane.append(media)
  media.src = result.data
  return () => {
    media.onerror = media.onloadedmetadata = null
    media.pause()
    media.removeAttribute("src")
    media.load()
  }
}

// The web view draws a PDF itself, with no script and no network. A data address gives the
// frame an origin of its own, so it cannot reach this page.
function pdf({pane, result, status}) {
  const frame = element("iframe", "viewer-frame")
  frame.title = result.title
  pane.classList.add("html")
  pane.append(frame)
  frame.src = result.data
  status.textContent = bytes(result.size)
}

let fonts = 0
function font(context) {
  const {pane, result, status} = context
  const family = "fern-preview-" + ++fonts, page = element("div", "viewer-font")
  let face, gone = false
  try {
    face = new FontFace(family, decode(result.data.split(",")[1]).buffer)
  } catch { /* The card explains a file that is not a font. */ }
  Promise.resolve(face?.load() ?? Promise.reject()).then(() => {
    if (gone) return
    document.fonts.add(face)
    page.style.fontFamily = "\"" + family + "\", var(--ui)"
    for (const [size, text] of [[44, "Aa Bb Cc 123"], [26, "The quick brown fox jumps over the lazy dog"], [17, "The quick brown fox jumps over the lazy dog"],
      [20, "ABCDEFGHIJKLMNOPQRSTUVWXYZ"], [20, "abcdefghijklmnopqrstuvwxyz"], [20, "0123456789 !?&@#$%*()[]{}/\\ “” ‘’ – …"], [20, "ÀÉÎÕÜ àéîõü ñ ç ß Ω λ π Ж я"]]) {
      const line = element("p", "", text)
      line.style.fontSize = size + "px"
      page.append(line)
    }
    pane.append(page)
    status.textContent = bytes(result.size)
  }).catch(() => { if (!gone) card(context, unsupported) })
  return () => {
    gone = true
    if (face) document.fonts.delete(face)
  }
}

function archive({pane, result, status}) {
  const list = element("ul", "viewer-entries")
  for (const [name, size] of result.entries) {
    const row = element("li", ""), path = visibleText(name), folder = path.endsWith("/"), cut = path.replace(/\/$/, "").lastIndexOf("/") + 1
    const label = element("span", "")
    label.append(element("i", "", path.slice(0, cut)), path.slice(cut))
    row.title = path
    row.append(label, element("b", "", folder ? "" : bytes(size)))
    list.append(row)
  }
  pane.append(result.entries.length ? list : element("p", "code-notice", "This archive is empty."))
  const total = count(result.total, "item"), shown = result.entries.length
  status.textContent = (result.partial ? "First " + (result.total > shown ? whole(shown) + " of " : "") : "") + total + " · " + bytes(result.size)
}

function writing({pane, result, status}) {
  const page = element("article", "viewer-writing")
  const all = result.text.split("\n"), shown = all.slice(0, 5000)
  for (const text of shown) page.append(element("p", "", visibleText(text)))
  pane.append(page)
  status.textContent = "Text only" + (result.clipped || shown.length < all.length ? " · first " + bytes(shown.join("\n").length) : "")
}

export const previews = {table, notebook, image:picture, audio:player, video:player, pdf, font, archive, document:writing, binary:card}
