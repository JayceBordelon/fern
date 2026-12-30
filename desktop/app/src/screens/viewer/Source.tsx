import { useApp } from "../../window/app"
// The lines of a file with their numbers. A long file is drawn in blocks, each one once it comes near.
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react"
import { colorLine, fileSyntax, skipLines, type Line, type Syntax } from "../../lib/highlight"
import { visibleText } from "../../lib/text"
import type { Item, Position, Viewer } from "../../state/viewer"
import { placed } from "../parts/placed"
import { find, jump, reveal } from "./place"

const size = 200
// About as many characters fit in a line. It only gives a height to what is not drawn yet.
const across = 90

// The colors of a line depend on all lines above it, such as an open comment. So this remembers how each block begins.
class Colors {
  private readonly states: (Syntax | undefined)[]

  constructor(path: string, private readonly lines: readonly string[]) {
    this.states = [fileSyntax(path, lines[0] ?? "")]
  }

  block(n: number) {
    return this.lines.slice(n * size, (n + 1) * size)
  }

  read(n: number): Line[] {
    for (let i = this.states.length; i <= n; i++) this.states.push(skipLines(this.block(i - 1), this.states[i - 1]))
    let state = this.states[n]
    return this.block(n).map((text) => {
      const next = colorLine(visibleText(text), state)
      state = next.state
      return next.line
    })
  }
}

interface SourceProps {
  path: string
  lines: readonly string[]
  item: Item
  paper: RefObject<HTMLElement | null>
}

export function Source({ path, lines, item, paper }: SourceProps) {
  const colors = useMemo(() => new Colors(path, lines), [path, lines]), blocks = Math.ceil(lines.length / size)
  const { line = 0, endLine = line } = item, blockOf = (row: number) => Math.floor(Math.max(0, row) / size), marked = line ? blockOf(line - 1) : -1
  // What the reader sees first, with its neighbors.
  const [drawn, setDrawn] = useState<ReadonlySet<number>>(() => {
    const first = blockOf(item.place?.row ?? line - 1)
    return new Set([first - 1, first, first + 1])
  })
  const code = useRef<HTMLDivElement>(null), place = useRef<Position>(null)
  useEffect(() => {
    const near = new IntersectionObserver((entries) => {
      const seen = entries.flatMap(({ isIntersecting, target }) => (isIntersecting && target instanceof HTMLElement ? Number(target.dataset["block"]) : []))
      if (!seen.length || !paper.current) return
      place.current = find(paper.current)
      setDrawn((before) => new Set([...before, ...seen]))
    }, { root: paper.current, rootMargin: "1200px 0px" })
    for (let n = 0; n < blocks; n++) {
      const node = !drawn.has(n) && code.current?.children[n]
      if (node) near.observe(node)
    }
    return () => near.disconnect()
  }, [paper, drawn, blocks])
  // What is drawn above the reader has another height than before.
  useLayoutEffect(() => {
    if (paper.current && place.current) reveal(paper.current, place.current)
    place.current = null
  })
  // A line that the user went to comes into sight. Where the file opens is the matter of whoever opened it.
  const before = useRef(line)
  useLayoutEffect(() => {
    if (line && line !== before.current && paper.current) jump(paper.current, line)
    before.current = line
  }, [paper, line])
  return (
    <div className="code mono" ref={code} style={{ "--digits": String(lines.length).length }}>
      {Array.from({ length: blocks }, (_, n) => {
        const from = n * size + 1, holds = line > 0 && line < from + size && endLine >= from
        return <Block key={from} n={n} colors={colors} drawn={drawn.has(n) || n === marked} from={holds ? line : 0} to={holds ? endLine : 0} />
      })}
    </div>
  )
}

interface BlockProps {
  n: number
  colors: Colors
  drawn: boolean
  // The marked lines, if there are some in this block.
  from: number
  to: number
}

const Block = memo(function Block({ n, colors, drawn, from, to }: BlockProps) {
  const { viewer } = useApp()
  if (!drawn) {
    const rows = colors.block(n).reduce((sum, { length }) => sum + Math.max(1, Math.ceil(length / across)), 0)
    return <div data-block={n} style={{ height: `calc(${rows} * var(--small-line))` }} />
  }
  return (
    <div className="code-block" data-block={n}>
      {colors.read(n).map((spans, i) => {
        const row = n * size + i, line = row + 1
        return (
          <div key={line} className="code-line" data-row={row} data-line={line} data-marked={(line >= from && line <= to) || undefined}>
            <button type="button" className="code-number" tabIndex={-1} aria-label={"Mark line " + line} data-number={line} onClick={(event) => mark(viewer, line, event.shiftKey)} />
            <code><Spans line={spans} />{"\n"}</code>
          </div>
        )
      })}
    </div>
  )
})

export const Spans = ({ line }: { line: Line }) => placed(line).map(({ item: [text, kind], place }) => (kind ? <span key={place} data-token={kind}>{text}</span> : text))

// A second click on the only marked line lets go of it, and Shift marks everything up to the line.
function mark(viewer: Viewer, line: number, extend: boolean) {
  const { line: from = 0, endLine: to = from } = viewer.state.get().shown?.item ?? {}
  if (extend && from) viewer.mark(Math.min(from, line), Math.max(to, line))
  else if (from === line && to === line) viewer.mark()
  else viewer.mark(line)
}
