// Git supplies the patch. Its lines keep their numbers in the old and in the new file.
import { colorLine, fileSyntax, type Line } from "./highlight"
import { visibleText } from "./text"

export interface DiffRow {
  // "\\" marks a remark of Git about the line before it.
  sign: " " | "+" | "-" | "\\"
  text: string
  before?: number
  after?: number
}

export interface Hunk {
  header: string
  rows: DiffRow[]
}

export function parseDiff(patch: string) {
  const hunks: Hunk[] = []
  let hunk: Hunk | undefined
  let before = 0, after = 0, oldLeft = 0, newLeft = 0
  for (const raw of patch.split(/\r?\n/)) {
    const range = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(raw)
    if (range) {
      before = Number(range[1])
      after = Number(range[3])
      oldLeft = Number(range[2] ?? 1)
      newLeft = Number(range[4] ?? 1)
      hunk = { header: raw, rows: [] }
      hunks.push(hunk)
      continue
    }
    if (!hunk) continue
    // Git can omit the leading context space on blank lines.
    const sign = raw[0] ?? (oldLeft && newLeft ? " " : "")
    if (sign === "\\") {
      hunk.rows.push({ sign, text: raw })
      continue
    }
    if ((sign !== " " && sign !== "+" && sign !== "-") || !(oldLeft || newLeft)) continue
    const row: DiffRow = { sign, text: raw.slice(1) }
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

// An earlier insertion can move every later header without changing its edit.
export const edits = (hunk: Hunk) =>
  hunk.rows.filter((row) => row.sign !== " ").map((row) => row.sign + row.text).join("\n")

export function newestHunk(previous: Hunk[], next: Hunk[]) {
  const seen = new Set(previous.map(edits))
  return next.findLast((hunk) => !seen.has(edits(hunk)))
}

// Where the file of today has the change: its first new line, or the one after what was removed.
export function changedLine({ rows }: Pick<Hunk, "rows">) {
  const added = rows.find(({ sign }) => sign === "+"), removed = rows.findIndex(({ sign }) => sign === "-")
  return (added ?? rows.slice(removed).find(({ after }) => after))?.after
}

export interface DiffLine extends DiffRow {
  code: Line
}

// Colors both sides of a diff. A removed line continues the old file, an added one the new file.
export function colorDiff(path: string, hunks: Hunk[]) {
  const top = hunks[0]?.rows[0]
  // The first line can name the language of a script without an extension.
  const syntax = fileSyntax(path, top && (top.before ?? top.after) === 1 ? top.text : "")
  let plus = 0, minus = 0
  const colored = hunks.map(({ header, rows }) => {
    let left = syntax, right = syntax
    return {
      header: visibleText(header),
      rows: rows.map((row): DiffLine => {
        const text = visibleText(row.text)
        if (row.sign === "\\") return { ...row, text, code: [[text]] }
        const { line, state } = colorLine(text, row.sign === "-" ? left : right)
        if (row.before != null) left = state
        if (row.after != null) right = state
        if (row.sign === "-") minus++
        if (row.sign === "+") plus++
        return { ...row, text, code: line }
      }),
    }
  })
  return { hunks: colored, plus, minus }
}

// Only the names of the files come from a tool call. They still have to match a Git change in the
// Orchestrator's checkout before any source can be shown.
export function editPaths({ icon, target }: { icon: string; target?: string }, args: readonly (readonly [string, string])[] = []) {
  if (!["edit", "write", "fileChange"].includes(icon)) return []
  const names = new Set<string>()
  if (target) names.add(target)
  for (const [label, value] of args) {
    if (!["Added", "Deleted", "Updated", "Moved"].includes(label)) continue
    for (const row of value.split("\n"))
      for (const path of label === "Moved" ? row.split(" → ") : [row]) if (path) names.add(path)
  }
  return [...names].map((name) => name.replace(/^(?:\.\/)+/, ""))
}
