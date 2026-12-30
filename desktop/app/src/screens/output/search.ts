import { linked } from "../../lib/command"

export interface Part {
  text: string
  // Where it leads, if it is a link.
  href?: string
  // Which match it belongs to, from 0.
  match?: number
}

// A letter whose small form is longer stays as it is, or it would move every place behind it.
const small = (text: string) => {
  const all = text.toLowerCase()
  return all.length === text.length ? all : text.replaceAll(/\P{ASCII}/gu, (letter) => (letter.toLowerCase().length === letter.length ? letter.toLowerCase() : letter)).replaceAll(/[A-Z]/g, (letter) => letter.toLowerCase())
}

// Cuts a text at its links and at every match, whatever the case of its letters. Joined, the pieces are exactly the text.
export function search(text: string, query: string): { pieces: Part[]; found: number } {
  const matches: number[] = [], wanted = small(query), all = small(text)
  if (wanted) for (let at = all.indexOf(wanted); at >= 0; at = all.indexOf(wanted, at + wanted.length)) matches.push(at)
  const pieces: Part[] = []
  let at = 0, next = 0
  for (const piece of linked(text)) {
    const link = typeof piece === "string" ? {} : piece, end = at + (typeof piece === "string" ? piece : piece.href).length
    while (at < end) {
      const start = matches[next] ?? Infinity, inside = at >= start, stop = Math.min(end, inside ? start + wanted.length : start)
      pieces.push({ text: text.slice(at, stop), ...link, ...(inside ? { match: next } : {}) })
      if (inside && stop === start + wanted.length) next++
      at = stop
    }
  }
  return { pieces, found: matches.length }
}
