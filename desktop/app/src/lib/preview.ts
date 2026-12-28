// A file as data that a screen can draw. Every value from the file is text, or the source of an image, a player
// or a frame that cannot run anything.
import type { Document } from "../bridge/data"
import { colorDiff, edits, newestHunk, parseDiff, type Hunk } from "./diff"
import { bytes, describeFile, fileFamily, minified, pictured, rendered, type Mode } from "./files"
import { cleanTerminal, prettyJSON, visibleText } from "./text"

const cellLimit = 30000, rowLimit = 2000, columnLimit = 100, textLimit = 20000, notebookLimit = 400, outputLimit = 50, paragraphLimit = 5000
const unsupported = "This window cannot show the file. It may be damaged or use an unsupported format."

const whole = (n: number) => n.toLocaleString("en-US")
const count = (n: number, what: string) => whole(n) + " " + what + (n === 1 ? "" : "s")
const clip = (text: string, limit: number) => (text.length > limit ? text.slice(0, limit) + "…" : text)
export const decode = (text: string) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0))

// Quotes can hold separators and line breaks. Rows past the limit are counted and dropped.
export function parseTable(text: string, tabs = false) {
  const [head] = text.split("\n", 1) as [string]
  const mark = tabs ? "\t" : [",", ";", "\t", "|"].reduce((a, b) => (head.split(b).length > head.split(a).length ? b : a))
  const rows: string[][] = []
  let row: string[] = [], total = 0, cell = "", at = 0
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
      const from = ++at
      let stop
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
  return { rows, total }
}

export interface Cell {
  text: string
  number: boolean
}

// The host reads a spreadsheet itself and sends its rows.
function table(path: string, { text = "", clipped, rows: given, total: all = 0 }: Document) {
  const { rows, total } = given ? { rows: given, total: all } : parseTable(text, /\.tsv$/i.test(path))
  if (!rows.length) return { kind: "notice", text: "This table is empty.", status: "" } as const
  const widest = rows.reduce((most, row) => Math.max(most, row.length), 0), columns = Math.min(columnLimit, widest)
  const shown = rows.slice(0, Math.max(1, Math.floor(cellLimit / columns))).map((row) =>
    Array.from({ length: columns }, (_, n): Cell => {
      const text = clip(visibleText(row[n] ?? ""), 500)
      return { text, number: /^\s*[-+]?[$€£]?\d[\d.,]*\s*%?$/.test(text) }
    }))
  const size = count(total - 1, "row") + " × " + count(widest, "column")
  return {
    kind: "table", head: shown[0]!.map(({ text }) => text), rows: shown.slice(1),
    status: shown.length < total || columns < widest || clipped ?
      "First " + count(shown.length - 1, "row") + " of " + (clipped ? "more than " : "") + size : size,
  } as const
}

// The parts of a notebook that the page reads. All of it comes from the file, so none of it can be trusted.
interface RawOutput {
  output_type?: unknown
  traceback?: unknown
  ename?: unknown
  evalue?: unknown
  text?: unknown
  data?: Record<string, unknown>
}
interface RawCell {
  cell_type?: unknown
  source?: unknown
  input?: unknown
  execution_count?: unknown
  outputs?: unknown
}

export type CellOutput = { kind: "text"; text: string; failed: boolean } | { kind: "image"; url: string } | { kind: "live" }
export type NotebookCell =
  | { kind: "markdown"; text: string }
  // A code cell has a language. Any other cell shows its text as it is.
  | { kind: "code"; text: string; language: string; count: number | null; outputs: CellOutput[] }

const joined = (value: unknown) => (Array.isArray(value) ? value.join("") : typeof value === "string" ? value : "")
const isObject = (value: unknown): value is object => !!value && typeof value === "object"

function output(raw: RawOutput): CellOutput[] {
  const plain = (text: string, failed = false): CellOutput[] => [{ kind: "text", text: clip(visibleText(cleanTerminal(text)), textLimit), failed }]
  if (raw.output_type === "error") {
    const trace = Array.isArray(raw.traceback) ? raw.traceback.map((line) => line + "\n").join("") : ""
    return plain(trace || raw.ename + ": " + raw.evalue, true)
  }
  if (raw.output_type === "stream") return plain(joined(raw.text))
  const rich = raw.data ?? {}
  for (const type of ["image/png", "image/jpeg", "image/gif"]) {
    const picture = joined(rich[type]).replace(/\s/g, "")
    if (/^[A-Za-z\d+/]+=*$/.test(picture)) return [{ kind: "image", url: "data:" + type + ";base64," + picture }]
  }
  const text = joined(rich["text/plain"])
  return text ? plain(text) : Object.keys(rich).length ? [{ kind: "live" }] : []
}

function notebook({ text = "" }: Document) {
  let book: { cells?: unknown; worksheets?: { cells?: unknown }[]; metadata?: Record<string, Record<string, unknown> | undefined> } | null = null
  try {
    book = JSON.parse(text)
  } catch { /* Handled below with other damaged notebooks. */ }
  const cells = book?.cells ?? book?.worksheets?.[0]?.cells
  if (!Array.isArray(cells)) return { kind: "notice", text: "This notebook is damaged. Open its source instead.", status: "" } as const
  const language = String(book!.metadata?.kernelspec?.language || book!.metadata?.language_info?.name || "python")
  return {
    kind: "notebook", status: count(cells.length, "cell") + (cells.length > notebookLimit ? ", first " + notebookLimit + " shown" : ""),
    cells: cells.slice(0, notebookLimit).filter(isObject).flatMap((cell: RawCell): NotebookCell[] => {
      const text = visibleText(joined(cell.source ?? cell.input)), outputs = Array.isArray(cell.outputs) ? cell.outputs : []
      if (cell.cell_type === "markdown") return [{ kind: "markdown", text }]
      if (!text && !outputs.length) return []
      return [{
        kind: "code", text, language: cell.cell_type === "code" ? language : "",
        count: Number.isInteger(cell.execution_count) ? (cell.execution_count as number) : null,
        outputs: outputs.slice(0, outputLimit).filter(isObject).flatMap(output),
      }]
    }),
  } as const
}

// The first bytes of a file, `across` in a row.
export function hexDump(text: string, across: number) {
  const data = decode(text), rows = []
  for (let at = 0; at < data.length; at += across) {
    const row = [...data.slice(at, at + across)], cells = row.map((byte) => byte.toString(16).padStart(2, "0")).join(" ")
    const letters = row.map((byte) => (byte > 31 && byte < 127 ? String.fromCharCode(byte) : "·")).join("")
    rows.push(at.toString(16).padStart(4, "0") + "  " + cells.padEnd(across * 3 - 1) + "  " + letters)
  }
  return rows.join("\n")
}

// A page for a sandboxed frame. It parses in an inert template. The page can style itself, but it cannot
// navigate the frame, fetch anything, submit forms or run code.
export function framed(text: string) {
  const template = document.createElement("template")
  template.innerHTML = text
  for (const node of template.content.querySelectorAll("script, meta, link, base, iframe, object, embed")) node.remove()
  for (const node of template.content.querySelectorAll("a, area")) {
    node.removeAttribute("href")
    node.removeAttribute("xlink:href")
  }
  // The first layer yields to every rule of the page itself.
  return '<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:; base-uri \'none\'; form-action \'none\'">' +
    "<style>@layer{pre{white-space:pre-wrap;overflow-wrap:break-word}}</style>" + template.innerHTML
}

function archive({ entries = [], total = 0, partial, size = 0 }: Document) {
  const shown = entries.length
  return {
    kind: "archive",
    entries: entries.map(([name, size]) => {
      const path = visibleText(name), cut = path.replace(/\/$/, "").lastIndexOf("/") + 1
      return { path, folder: path.slice(0, cut), name: path.slice(cut), size: path.endsWith("/") ? "" : bytes(size) }
    }),
    status: (partial ? "First " + (total > shown ? whole(shown) + " of " : "") : "") + count(total, "item") + " · " + bytes(size),
  } as const
}

function writing({ text = "", clipped }: Document) {
  const all = text.split("\n"), paragraphs = all.slice(0, paragraphLimit)
  return {
    kind: "document", paragraphs: paragraphs.map(visibleText),
    status: "Text only" + (clipped || paragraphs.length < all.length ? " · first " + bytes(paragraphs.join("\n").length) : ""),
  } as const
}

function source(path: string, result: Document) {
  const { text = "", kind, encoding, clipped, size = 0 } = result
  const pretty = kind === "json" && minified(text) && prettyJSON(text, Infinity), lines = (pretty || text).split(/\r?\n/)
  if (lines.at(-1) === "") lines.pop()
  const notes = [
    count(lines.length, "line"), pretty && "formatted", encoding,
    clipped && "first " + bytes(text.length) + (/\.gz$/i.test(path) ? "" : " of " + bytes(size)),
  ]
  return { kind: "source", lines, status: notes.filter(Boolean).join(" · ") } as const
}

// A new version of a diff keeps the reader's place: `known` is the diff on screen.
function changes(path: string, text: string, known?: Hunk[]) {
  const hunks = parseDiff(text), fresh = known && newestHunk(known, hunks)
  const { hunks: colored, plus, minus } = colorDiff(path, hunks)
  return { kind: "diff", parsed: hunks, hunks: colored, plus, minus, fresh: fresh ? hunks.indexOf(fresh) : -1, status: count(hunks.length, "hunk") } as const
}

// Where a hunk went that the reader looks at.
export function sameHunk(before: Hunk | undefined, hunks: readonly Hunk[]) {
  const wanted = before && edits(before)
  return before ? hunks.findIndex((hunk) => edits(hunk) === wanted) : -1
}

const media = ["image", "audio", "video", "pdf", "font"] as const
type Media = (typeof media)[number]

// What stands in for a file that has no view.
const card = ({ type = "", size = 0, hex = "" }: Document, notice: string) =>
  ({ kind: "binary", type, size: bytes(size), notice, hex, status: bytes(size) }) as const

export function preview(path: string, result: Document, known?: Hunk[]) {
  const { kind, notice, text = "", data = "", size = 0, title = "" } = result
  if (kind === "binary") return card(result, notice ?? "")
  if (notice) return { kind: "notice", text: notice, status: "" } as const
  switch (kind) {
    case "diff": return changes(path, text, known)
    case "markdown": return { kind, text, status: "" } as const
    case "html": return { kind, page: framed(text), title, status: "" } as const
    case "table": return table(path, result)
    case "notebook": return notebook(result)
    case "archive": return archive(result)
    case "document": return writing(result)
    default:
      // The web view can still fail to decode it. Then the card shows.
      if (media.includes(kind as Media))
        return { kind: kind as Media, url: data, title, status: kind === "pdf" || kind === "font" ? bytes(size) : "", card: card(result, unsupported) }
      return source(path, result)
  }
}

export type Preview = ReturnType<typeof preview>

// The ways to look at a file. Indented JSON reads the same either way, so it needs no second one.
export function views(path: string, { kind, text = "" }: Document, mode: Mode, asDiff: boolean): { mode: Mode; label: string }[] {
  const plain = fileFamily(path) === "json" && !minified(text)
  if (pictured(path) || kind === "binary") return []
  if (asDiff || plain || !rendered(path)) return [{ mode: "diff", label: "Diff" }, { mode: mode === "render" ? "render" : "file", label: "File" }]
  return [{ mode: "render", label: "Render" }, { mode: "file", label: "Source" }]
}

export const fileLabel = (path: string, result: Document) => describeFile(path, result.text)
