// Color source text one line at a time, so a stream repaints only its unfinished line.
// The spans of a line joined are always exactly that line, which keeps copying and selection exact.
import { diff, languageOf, lines, output, prompt, rulesFor, shell, string, type Grammar, type Kind } from "./languages"

export type Span = readonly [text: string, kind?: string]
export type Line = readonly Span[]

interface Open { kind: Kind, end: RegExp }
export interface Syntax {
  rules: Grammar
  // How many more spans this text may cost.
  left: number
  stack: Grammar[]
  open?: Open
  more?: boolean
}

// A reply can hold anything. Bound the matching per line, the nesting and the spans per block.
const lineLimit = 2000, spanLimit = 8000, fileLimit = 40000, depthLimit = 24

const patch = /^(?:diff --git |--- (?:a\/|\/dev\/null)|@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@)/
const record = /^\s*(?:"[^"\\]*(?:\\.[^"\\]*)*"\s*:|\{\s*"|\[\s*[{"])/, element = /^\s*<\/?[A-Za-z][\w:-]*(?:\s[^<>]*)?\/?>/

type Token = [kind: string, from: number, to: number]

// The stack holds the grammars entered so far. The open token runs until its own end.
function scan(line: string, rules: Grammar, open: Open | undefined, stack: Grammar[]) {
  const tokens: Token[] = []
  let from = 0, to = 0, next: Open | undefined
  const add = (kind: Kind) => {
    if (!kind || to <= from) return
    const last = tokens.at(-1)
    if (last?.[0] === kind && last[2] === from) last[2] = to
    else tokens.push([kind, from, to])
  }
  for (;;) {
    if (open) {
      open.end.lastIndex = to
      const closed = open.end.test(line)
      to = closed ? open.end.lastIndex : line.length
      add(open.kind)
      if (!closed) return { tokens, open, stack }
      open = undefined
    }
    const at = to, { rules: list, pattern, fill } = stack.at(-1) ?? rules
    pattern.lastIndex = to
    const match = pattern.exec(line)
    if (fill) {
      from = at
      to = match ? match.index : line.length
      add(fill)
    }
    if (!match) {
      const ends = stack.findIndex(({ line }) => line)
      return { tokens, open: next, stack: ends < 0 ? stack : stack.slice(0, ends) }
    }
    const [token] = match, [kind, , then] = list[match.indexOf(token, 1) - 1]
    from = match.index
    to = pattern.lastIndex
    // An escape can end in the middle of an emoji.
    if ((line.charCodeAt(to) & 0xfc00) === 0xdc00) to++
    if (then instanceof RegExp) {
      open = { kind: typeof kind === "function" ? kind(token, line, from) : kind, end: then }
      continue
    }
    if (typeof then === "function") next = { kind: string, end: then(token) }
    else if (then) {
      const enter = then.push ?? then.swap
      if (!then.push) stack = stack.slice(0, -1)
      if (enter && stack.length < depthLimit) stack = [...stack, enter(token)]
    }
    add(typeof kind === "function" ? kind(token, line, from) : kind)
  }
}

// Terminal text mixes prompts, patches, records and logs, so choose its rules line by line.
function read(line: string, { rules, open, stack, more, left }: Syntax) {
  const log = output()
  if (!open && !stack.length && (rules === shell() || rules === diff()) && prompt.test(line)) rules = log
  if (rules === log && patch.test(line)) rules = diff()
  let use = rules
  if (rules === log) {
    if (more || prompt.test(line)) use = shell()
    else if (record.test(line)) use = lines.json()
    else if (element.test(line)) use = lines.markup()
  }
  const { tokens, open: rest, stack: inner } = scan(line, use, open, stack)
  left -= tokens.length + 1
  const state: Syntax | undefined = left > 0 ? {
    rules, left, open: use === rules ? rest : undefined, stack: use === rules ? inner : [],
    more: use !== rules && use === shell() && line.endsWith("\\"),
  } : undefined
  return { tokens, state }
}

const begin = (rules?: Grammar, left = spanLimit): Syntax | undefined => rules && { rules, left, stack: [] }

// An unlabelled block reads as terminal output. An unknown language stays plain.
export const startSyntax = (language: string) => begin(language ? rulesFor(language) : output())

// A file goes by its name or its first line, and an unknown one stays plain.
export function fileSyntax(path: string, text: string) {
  const language = languageOf(path, text)
  return begin(language ? rulesFor(language) : undefined, fileLimit)
}
const cut = (line: string) => line.length > lineLimit ? line.slice(0, lineLimit).replace(/[\ud800-\udbff]$/, "") : line

// Read lines without coloring them, so a window in the middle of a file starts with the right colors.
export function skipLines(lines: string[], state?: Syntax) {
  for (const line of lines) if (state) state = read(cut(line), { ...state, left: fileLimit }).state
  return state && { ...state, left: fileLimit }
}

// One line and the state for the next. No state means plain text.
export function colorLine(text: string, state?: Syntax): { line: Line, state?: Syntax } {
  if (!state) return { line: text ? [[text]] : [] }
  const { tokens, state: next } = read(cut(text), state), line: Span[] = []
  let at = 0
  for (const [kind, from, to] of tokens) {
    if (at < from) line.push([text.slice(at, from)])
    line.push([text.slice(from, to), kind])
    at = to
  }
  if (at < text.length) line.push([text.slice(at)])
  return { line, state: next }
}

// Finished text, such as a command or a tool result.
export function colorText(text: string, language = ""): Line[] {
  let state = startSyntax(language)
  return text.split("\n").map(row => {
    const next = colorLine(row, state)
    state = next.state
    return next.line
  })
}

export const lineText = (line: Line) => line.map(([text]) => text).join("")
