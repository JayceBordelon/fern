// Diffs for the scripted agents. A change is written as in a patch: every line starts with its sign, and `@@ 12` begins
// a part at line 12 of the file.
import type { FileChange } from "../state/agents"

export interface Change {
  path: string
  kind: FileChange["kind"]
  rows: readonly string[]
}

export const change = (kind: FileChange["kind"], path: string, text: string): Change =>
  ({ path, kind, rows: text.replace(/^\n|\n$/g, "").split("\n") })

// The same change with a counted head for every part.
export function patch({ path, kind, rows }: Change): FileChange {
  const parts: { at: number; rows: string[] }[] = []
  for (const row of rows) {
    const at = /^@@ (\d+)/.exec(row)
    if (at || !parts.length) parts.push({ at: at ? Number(at[1]) : 1, rows: [] })
    if (!at) parts.at(-1)!.rows.push(row)
  }
  let moved = 0
  const text = parts.map(({ at, rows }) => {
    const before = rows.filter((row) => row[0] !== "+").length, after = rows.filter((row) => row[0] !== "-").length
    const head = `@@ -${kind === "A" ? 0 : at},${before} +${at + moved},${after} @@`
    moved += after - before
    return [head, ...rows].join("\n")
  })
  return { path, kind, patch: text.join("\n") }
}

// The change while an agent still writes it. Lines that were there before stay, new ones come one after another.
export function grow(before: Change | undefined, after: Change, share: number): Change {
  const old = before?.rows ?? [], { rows } = after
  // The longest list of lines that both have, from the end.
  const same = Array.from({ length: old.length + 1 }, () => new Array<number>(rows.length + 1).fill(0))
  for (let i = old.length - 1; i >= 0; i--)
    for (let n = rows.length - 1; n >= 0; n--)
      same[i]![n] = old[i] === rows[n] ? same[i + 1]![n + 1]! + 1 : Math.max(same[i + 1]![n]!, same[i]![n + 1]!)
  const fresh = new Set<number>()
  for (let i = 0, n = 0; n < rows.length; ) {
    if (i < old.length && old[i] === rows[n]) i++, n++
    else if (i < old.length && same[i + 1]![n]! >= same[i]![n + 1]!) i++
    else fresh.add(n++)
  }
  const due = Math.ceil(fresh.size * share), shown = new Set([...fresh].slice(0, due))
  return { ...after, rows: rows.filter((row, n) => !fresh.has(n) || shown.has(n) || row.startsWith("@@")) }
}
