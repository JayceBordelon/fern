// Lines of code with their colors. A long text is split, so new lines at its end leave the rest alone and the web
// view lays out only what is near the screen.
import { memo } from "react"
import type { colorDiff } from "../lib/diff"
import type { Line } from "../lib/highlight"

const chunk = 64

export function Code({ lines }: { lines: readonly Line[] }) {
  const parts = []
  for (let from = 0; from < lines.length; from += chunk) {
    const to = Math.min(lines.length, from + chunk)
    parts.push(<Lines key={from} lines={lines} from={from} to={to} last={lines[to - 1]} more={to < lines.length} />)
  }
  return <code>{parts}</code>
}

interface Part {
  lines: readonly Line[]
  from: number
  to: number
  // Lines change only from the end, so the last one tells for all of them.
  last: Line | undefined
  more: boolean
}

const Lines = memo(function Lines({ lines, from, to, more }: Part) {
  return (
    <span className="lines" style={{ "--lines": to - from }}>
      {lines.slice(from, to).map((line, i) => <span key={i}><Spans line={line} />{from + i < to - 1 || more ? "\n" : ""}</span>)}
    </span>
  )
}, (a, b) => a.last === b.last && a.from === b.from && a.to === b.to && a.more === b.more)

const Spans = ({ line }: { line: Line }) => line.map(([text, kind], i) => (kind ? <span key={i} data-token={kind}>{text}</span> : text))

const signs: Record<string, string> = { "+": "added", "-": "removed" }

// `fresh` is the hunk that came last.
export function Diff({ hunks, fresh }: { hunks: ReturnType<typeof colorDiff>["hunks"]; fresh: number }) {
  return hunks.map(({ header, rows }, i) => (
    <table key={i} className="diff" data-fresh={i === fresh || undefined}>
      <caption>{header}</caption>
      <tbody>
        {rows.map(({ sign, before, after, code }, n) => (
          <tr key={n} data-change={signs[sign]}>
            <td>{before}</td><td>{after}</td><td>{sign}</td><td><code><Spans line={code} /></code></td>
          </tr>
        ))}
      </tbody>
    </table>
  ))
}
