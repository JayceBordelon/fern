import { useApp } from "../../window/app"
import { useId, useState } from "react"
import type { Shown } from "../../state/viewer"
import { composes } from "../../lib/keys"
import { Button } from "../../parts/Button"

// "17" or "3-7", as numbers in the right order.
export function parseLines(text: string): readonly [from: number, to: number] | undefined {
  const [, from = "", to = from] = /^\s*(\d{1,7})\s*(?:[-–:]\s*(\d{1,7})\s*)?$/.exec(text) ?? []
  const [first, last] = [Number(from), Number(to || from)].toSorted((a, b) => a - b)
  return first && last ? [first, last] : undefined
}

// What kind of file it is and how much of it there is.
export function Foot({ shown: { item, label, preview } }: { shown: Shown }) {
  const { viewer } = useApp(), about = [item.path && label, preview.status].filter(Boolean).join(" · ")
  return about && (
    <footer className="pane-foot small">
      <span>{about}</span>
      {preview.kind === "html" && <Button className="bar-button" onClick={() => void viewer.reveal(true)}>Open in browser</Button>}
      {preview.kind === "source" && <GoTo key={item.path} line={item.line} endLine={item.endLine} last={preview.lines.length} onGo={(from, to) => viewer.mark(from, to)} />}
    </footer>
  )
}

interface GoToProps {
  line: number | undefined
  endLine: number | undefined
  last: number
  onGo: (from?: number, to?: number) => void
}

// Marks lines and goes there. An empty field lets go of them.
function GoTo({ line, endLine, last, onGo }: GoToProps) {
  const id = useId(), [text, setText] = useState<string | null>(null)
  const marked = line ? (endLine && endLine !== line ? `${line}-${endLine}` : String(line)) : ""
  function go() {
    if (text === null) return
    const lines = parseLines(text)
    if (lines && lines[0] <= last) onGo(lines[0], Math.min(last, lines[1]))
    else if (!text.trim()) onGo()
    setText(null)
  }
  return (
    <span className="go-to">
      <label htmlFor={id}>Line</label>
      <input id={id} className="number-field number" inputMode="numeric" placeholder={`1-${last}`} value={text ?? marked} onChange={(event) => setText(event.target.value)} onBlur={go} onKeyDown={(event) => {
        if (composes(event.nativeEvent)) return
        if (event.key === "Enter") go()
        else if (event.key === "Escape" && text !== null) {
          event.preventDefault()
          setText(null)
        }
      }} />
    </span>
  )
}
