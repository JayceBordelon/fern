// Markdown of a reply as a tree of plain data. Nothing in it is markup: a component draws the
// nodes, and text stays text. New text changes only the open end of the tree, and every node
// carries the number of its last change, so finished parts are never drawn again.
import { colorLine, colorText, lineText, startSyntax, type Line, type Syntax } from "./highlight"
import { parseLink } from "./links"
import { cleanTerminal, prettyJSON } from "./text"

export type Tag = "root" | "p" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6" | "blockquote" | "ul" | "ol" | "li" | "hr" | "br" |
  "strong" | "em" | "del" | "code" | "link" | "check" | "table" | "thead" | "tbody" | "tr" | "th" | "td" | "codeblock"
// The lines of a code block are its children, without their line breaks.
export type Child = Node | Line | string

let clock = 0
export class Node {
  parent?: Node
  children: Child[] = []
  stamp = ++clock
  start?: number
  align?: "center" | "right"
  checked?: boolean
  task?: boolean
  language?: string
  href?: string
  title?: string
  // The source of a formula. The children are what to show if it cannot be drawn.
  equation?: string

  constructor(readonly tag: Tag, fields: Partial<Node> = {}, ...children: Child[]) {
    Object.assign(this, fields)
    for (const child of children) this.append(child)
  }
  append(...children: Child[]) {
    for (const child of children) if (child instanceof Node) child.parent = this
    this.children.push(...children)
    this.touch()
  }
  truncate(count: number) {
    if (this.children.length <= count) return
    this.children.length = count
    this.touch()
  }
  touch() {
    clock++
    for (let node: Node | undefined = this; node; node = node.parent) node.stamp = clock
  }
  get text(): string {
    return this.children.map(child => typeof child === "string" ? child : child instanceof Node ? child.text : lineText(child))
      .join(this.tag === "codeblock" ? "\n" : "")
  }
}

const codeSpan = /(`+)(?!`)(.+?)(?<!`)\1(?!`)/y
const markdownLink = /!?\[([^\[\]\n]*)\]\(((?:[^()\n]|\([^()\n]*\))*)\)/y

function link(href: string, label?: string) {
  const target = parseLink(href, label)
  if (!target) return
  const node = new Node("link", { href: target.href, title: target.title })
  if (target.external && label) inline(node, label, 0, false)
  else node.append(target.label)
  return node
}

interface Group { group: Node, count: number }
interface Tail extends Group { offset: number }
interface Pending extends Group { text: string }

// Only paired markers and validated destinations create nodes.
function inline(parent: Node, text: string, endOffset = 0, links = true) {
  // Only paired markers consume text. Keep unmatched openers literal while streaming.
  const open: { mark: string, index: number, from: number }[] = [], parts: { start: number, end: number, node: Node }[] = []
  // Leave punctuation in the tail, without splitting a delimiter run or escape.
  const separator = /(?:(?![\\`*_~\[])\p{P})*\s/uy
  let tail: Tail | undefined, unfinished = false
  function fill(node: Node, start: number, end: number, from: number) {
    for (const part of parts.slice(from)) {
      if (part.start > start) node.append(text.slice(start, part.start))
      node.append(part.node)
      start = part.end
      separator.lastIndex = start
      if (endOffset && node === parent && !open.length && !unfinished && separator.test(text)) {
        tail = { group: parent, count: parent.children.length, offset: endOffset - text.length + start }
      }
    }
    parts.length = from
    if (start < end) node.append(text.slice(start, end))
  }
  const tokens = /\\(?:`+|\*+|_+|~+|\[|<|\\)|\n|`+|!?\[|<[^<>\n]*>|<|(?<![^\s*_~])(?:https:\/\/|file:\/\/\/)[^\s<>"`]+|\*+|_+|~+/gi
  let match
  while ((match = tokens.exec(text))) {
    const [token] = match
    let start = match.index
    if (token[0] === "\\") continue
    if (token === "\n") {
      parts.push({ start, end: tokens.lastIndex, node: new Node("br") })
      continue
    }
    if (token[0] === "`") {
      codeSpan.lastIndex = start
      const code = codeSpan.exec(text)
      if (!code) unfinished = true
      else {
        tokens.lastIndex = codeSpan.lastIndex
        parts.push({ start, end: tokens.lastIndex, node: new Node("code", {}, code[2]) })
      }
      continue
    }
    if (!/^[*_~]/.test(token)) {
      if (!links) continue
      let href, label
      if (token.endsWith("[")) {
        markdownLink.lastIndex = start
        const pair = markdownLink.exec(text)
        if (!pair) {
          unfinished = true
          continue
        }
        tokens.lastIndex = markdownLink.lastIndex
        if (token === "![") continue
        label = pair[1]
        href = pair[2].replace(/\s+"[^"]*"$/, "")
      } else if (token[0] === "<") {
        if (token === "<") unfinished = true
        if (!/^<(?:https:\/\/|file:\/\/\/)/i.test(token)) continue
        href = token
      } else {
        href = token.replace(/[.,;:!?}\]]+$/, "")
        if (open.length) href = href.replace(/[*_~]+$/, "")
        if (!href.includes("(")) href = href.replace(/\)+$/, "")
        tokens.lastIndex = start + href.length
      }
      const node = link(href, label)
      if (node) parts.push({ start, end: tokens.lastIndex, node })
      continue
    }
    const end = tokens.lastIndex
    if (token.length > 3 || token[0] === "~" && token !== "~~") continue
    const word = token[0] === "_" ? /\w/ : null
    if (!/\s/.test(text[start - 1]) && !word?.test(text[end] ?? "")) {
      while (start < end && open.length && text.startsWith(open.at(-1)!.mark, start)) {
        const { mark, index, from } = open.pop()!
        const node = new Node(mark === "~~" ? "del" : mark.length === 2 ? "strong" : "em")
        fill(node, index + mark.length, start, from)
        start += mark.length
        parts.push({ start: index, end: start, node })
      }
    }
    if (end < text.length && !/\s/.test(text[end]) && !word?.test(text[start - 1] ?? "")) {
      // Bound the depth even for long runs of unmatched openers.
      while (start < end && open.length < 32) {
        const mark = text.slice(start, end - start === 3 ? start + 1 : end)
        open.push({ mark, index: start, from: parts.length })
        start += mark.length
      }
    }
  }
  fill(parent, 0, text.length, 0)
  return { tail, pending: open.length > 0 }
}

function cells(line: string) {
  const parts: string[] = []
  const tokens = /`+|\\\||\|/g
  let match, start = line.startsWith("|") ? 1 : 0
  tokens.lastIndex = start
  while ((match = tokens.exec(line))) {
    if (match[0] === "|") {
      parts.push(line.slice(start, match.index))
      start = tokens.lastIndex
    } else if (match[0][0] === "`") {
      codeSpan.lastIndex = match.index
      if (codeSpan.test(line)) tokens.lastIndex = codeSpan.lastIndex
    }
  }
  if (start < line.length) parts.push(line.slice(start))
  return parts.map(part => part.trim().replaceAll("\\|", "|"))
}

type Align = Node["align"][]

function tableHeader(line: string, next: string) {
  const divider = cells(next.trim())
  if (!divider.length || !divider.every(cell => /^:?-+:?$/.test(cell))) return
  const header = cells(line)
  if (header.length !== divider.length) return
  const align: Align = divider.map(cell => !cell.endsWith(":") ? undefined : cell.startsWith(":") ? "center" : "right")
  return { header, align }
}

function tableRow(parent: Node, tag: Tag, parts: string[], align: Align) {
  const row = new Node("tr")
  for (const [index, part] of parts.entries()) {
    const cell = new Node(tag, { align: align[index] })
    inline(cell, part)
    row.append(cell)
  }
  parent.append(row)
}

const rule = /^(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/

interface Frame { node: Node, list?: Node, indent?: number, width?: number }

// Consume just the indentation and quote markers belonging to the open blocks.
function continuation(raw: string, stack: Frame[]) {
  let depth = 0
  for (const frame of stack) {
    const line = raw.trimStart()
    if (frame.list) {
      const indent = raw.length - line.length
      if (line && indent <= frame.indent!) break
      raw = raw.slice(Math.min(indent, frame.width!))
    } else {
      if (!line.startsWith(">")) break
      raw = line.replace(/^> ?/, "")
    }
    depth++
  }
  return { raw, depth }
}

function blocks(container: Node, stack: Frame[], raw: string, depth: number) {
  let list = stack[depth]?.list
  stack.length = depth
  let parent = stack.at(-1)?.node ?? container
  while (stack.length < 32) {
    const line = raw.trimStart()
    if (line.startsWith(">")) {
      const node = new Node("blockquote")
      parent.append(node)
      stack.push({ node })
      parent = node
      raw = line.replace(/^> ?/, "")
    } else {
      const item = /^(?:[-+*]|(\d{1,9})[.)])\s+/.exec(line)
      if (!item || rule.test(line)) break
      const tag = item[1] ? "ol" : "ul"
      if (list?.tag !== tag) {
        list = new Node(tag, item[1] ? { start: Number(item[1]) } : {})
        parent.append(list)
      }
      const node = new Node("li"), indent = raw.length - line.length
      list.append(node)
      stack.push({ node, list, indent, width: indent + item[0].length })
      parent = node
      raw = line.slice(item[0].length)
    }
    list = undefined
  }
  return { parent, line: raw.trim() }
}

function task(entry: Node, line: string) {
  const match = /^\[([ xX])\](?:\s+|$)/.exec(line)
  if (!match) return line
  entry.task = true
  entry.append(new Node("check", { checked: match[1] !== " " }))
  return line.slice(match[0].length)
}

const trim = ({ group, count }: Group) => group.truncate(count)

// Where the last finished line left off, to resume inside an open block.
interface Saved {
  offset: number
  stack: Frame[]
  last?: Child
  counts: Group[]
  group?: Node
  marker?: string
  syntax?: Syntax
  align: Align
  pending?: Pending
  lookahead: number
  replay?: boolean
}
const fresh: Saved = { offset: 0, stack: [], counts: [], align: [], lookahead: 0 }

export class Markdown {
  readonly root = new Node("root")
  #text = ""
  #saved = fresh
  #tail?: Tail
  #formatted = false

  constructor(text = "") {
    this.update(text)
  }

  update(text: string) {
    if (text === this.#text) return
    if (this.#formatted) this.#reset()
    const previous = this.#text, container = this.root
    this.#text = text
    // A new line or table pipe can change the block containing the span.
    if (this.#tail && text.startsWith(previous)) {
      const suffix = text.slice(this.#tail.offset)
      if (!/[\n|]/.test(suffix)) {
        trim(this.#tail)
        this.#tail = inline(this.#tail.group, suffix.trimEnd(), text.trimEnd().length).tail ?? this.#tail
        return
      }
    }
    let saved = this.#saved
    if (saved.last && text.startsWith(previous.slice(0, saved.offset + saved.lookahead))) {
      // Resume inside an open block, discarding only its unfinished tail.
      saved.counts.forEach(trim)
      if (saved.replay && saved.pending) {
        trim(saved.pending)
        inline(saved.group!, saved.pending.text)
      }
    } else {
      container.truncate(0)
      saved = fresh
    }

    let { offset, group, marker, syntax, align, pending } = saved
    const stack = saved.stack.slice()
    const lines = text.slice(offset).split("\n")
    let sealed = 0, nextTail: Tail | undefined
    for (let i = 0; i < lines.length;) {
      const wrap = pending
      pending = undefined
      const { raw, depth } = continuation(lines[i++].replace(/\r$/, ""), stack)
      if (depth < stack.length) group = marker = undefined
      let parent = stack.at(-1)?.node ?? container, line = raw.trim()
      if (!marker && !(group?.tag === "tbody" && line.includes("|"))) {
        ({ parent, line } = blocks(container, stack, raw, depth))
        if (depth < stack.length) group = undefined
      }
      const fence = /^(`{3,}|~{3,})\s*(\S*)/.exec(line)
      const heading = /^(#{1,6})\s+(.+)/.exec(line)
      let header
      if (!marker && group?.tag !== "tbody" && line.includes("|") && lines[i]?.includes("|")) {
        const next = continuation(lines[i], stack)
        if (next.depth === stack.length) header = tableHeader(line, next.raw)
      }
      let lookahead = 0
      if (marker) {
        if (line.startsWith(marker) && /^(`+|~+)$/.test(line)) marker = group = undefined
        else {
          const next = colorLine(raw, syntax)
          group!.append(next.line)
          syntax = next.state
        }
      } else if (group?.tag === "tbody" && line.includes("|")) {
        tableRow(group, "td", cells(line), align)
      } else if (!line) {
        group = undefined
      } else if (fence) {
        marker = fence[1]
        syntax = startSyntax(fence[2])
        group = new Node("codeblock", { language: fence[2] })
        parent.append(group)
      } else if (rule.test(line)) {
        parent.append(new Node("hr"))
        group = undefined
      } else if (heading) {
        const title = new Node("h" + heading[1].length as Tag)
        inline(title, heading[2].replace(/\s+#+$/, ""))
        parent.append(title)
        group = undefined
      } else if (header) {
        const head = new Node("thead"), body = new Node("tbody")
        align = header.align
        tableRow(head, "th", header.header, align)
        i++
        parent.append(new Node("table", {}, head, body))
        group = body
      } else {
        // Revisit an open span only when a wrapped line could close it.
        if (wrap && group === wrap.group && /[*_~]/.test(line)) {
          // A correction to this line may need the unpaired text back.
          if (saved.pending?.group === group) saved = { ...saved, replay: true }
          trim(wrap)
          line = wrap.text + "\n" + line
        } else if (group && (group === parent || group.tag === "p")) {
          group.append(new Node("br"))
          if (wrap) pending = { ...wrap, text: wrap.text + "\n" + line }
        } else if (parent !== container && !parent.children.length) {
          group = parent
          if (parent.tag === "li" && depth < stack.length) line = task(parent, line)
        } else {
          group = new Node("p")
          parent.append(group)
        }
        const end = i === lines.length && !/[\n|]/.test(line) ? text.trimEnd().length : 0
        const count = group.children.length
        const result = inline(group, line, end)
        nextTail = result.tail
        if (result.pending) pending = { group, count, text: line }
        // Reuse a potential table header only if its following line is unchanged.
        if (line.includes("|")) {
          if (i + 1 >= lines.length) continue
          lookahead = lines[i].length + 1
        }
      }
      if (i < lines.length) {
        // The unfinished line can append to any open list, quote or leaf block.
        const nodes = [container]
        for (const { node, list } of stack) {
          if (list) nodes.push(list)
          nodes.push(node)
        }
        if (group && group !== nodes.at(-1)) nodes.push(group)
        const counts = nodes.map(group => ({ group, count: group.children.length }))
        saved = { offset, last: container.children.at(-1), stack: stack.slice(), counts, group, marker, syntax, align, pending, lookahead }
        sealed = i
      }
    }
    if (sealed) offset += lines.slice(0, sealed).join("\n").length + 1
    this.#saved = { ...saved, offset }
    this.#tail = nextTail
  }

  // Once nothing can follow: a reply that is only JSON becomes one block, JSON in a fence is
  // indented, and a block that is only a formula is marked as one.
  format() {
    if (this.#formatted) return
    this.#formatted = true
    const text = cleanTerminal(this.#text).trim(), json = prettyJSON(text)
    if (json) {
      this.root.truncate(0)
      this.root.append(new Node("codeblock", { language: "json" }, ...colorText(json, "json")))
      return
    }
    this.#walk(this.root, text.includes("$$") || text.includes("\\["))
  }

  #walk(node: Node, formulas: boolean) {
    for (const child of node.children) {
      if (!(child instanceof Node)) continue
      if (child.tag === "p" && formulas) {
        if (child.children.some(function flat(part): boolean {
          return part instanceof Node && (part.tag === "code" || part.tag === "link" || part.children.some(flat))
        })) continue
        const match = /^(?:\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\])$/.exec(child.text)
        if (match) mark(child, match[1] || match[2])
      } else if (child.tag === "codeblock") {
        const language = child.language!.toLowerCase()
        if (language === "math" || language === "latex") mark(child, child.text)
        else if (language === "json") {
          // Text that is already formatted keeps its lines, and with them the reader's selection.
          const formatted = prettyJSON(child.text)
          if (formatted && formatted !== child.text) {
            child.truncate(0)
            child.append(...colorText(formatted, language))
          }
        }
      } else this.#walk(child, formulas)
    }
  }

  #reset() {
    this.root.truncate(0)
    this.#text = ""
    this.#saved = fresh
    this.#tail = undefined
    this.#formatted = false
  }
}

function mark(node: Node, source: string) {
  if (!source || source.length > 4096) return
  node.equation = source
  node.touch()
}
