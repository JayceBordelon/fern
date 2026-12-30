import { ArrowDownIcon, ArrowUpIcon } from "@phosphor-icons/react"
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { commandOutcome, commandSigns } from "../../lib/command"
import { cleanTerminal, visibleText } from "../../lib/text"
import type { Printout } from "../../state/screens"
import { useStore } from "../../state/use"
import { useApp } from "../../window/app"
import { count } from "../../lib/words"
import { IconButton } from "../../parts/Button"
import { Sign } from "../../parts/Sign"
import { Button } from "../../parts/Button"
import { Copy } from "../parts/Copy"
import { useEntrance } from "../parts/hooks"
import { Pane } from "../parts/Pane"
import { placed } from "../parts/placed"
import { SearchField } from "../parts/SearchField"
import { search } from "./search"
import "./output.css"

// All that a command printed. While it runs, the end stays in sight until the reader scrolls up.
export function Output({ printout, beside, inert }: { printout: Printout; beside: boolean; inert: boolean }) {
  const { row } = useStore(printout.command), { outcome, status, note } = commandOutcome(row), { follow, screens } = useApp()
  const text = useMemo(() => visibleText(cleanTerminal(row.output)), [row.output]), lines = text ? text.replace(/\n$/, "").split("\n").length : 0
  const [query, setQuery] = useState(""), [at, setAt] = useState(0), { pieces, found } = useMemo(() => search(text, query), [text, query]), current = found ? at % found : -1
  const paper = useRef<HTMLElement>(null), end = useRef(true)
  useEntrance(paper)
  useLayoutEffect(() => {
    const node = paper.current
    if (node && text && end.current && !query) node.scrollTop = node.scrollHeight
  }, [text, query])
  useEffect(() => {
    if (query && current >= 0) paper.current?.querySelector(`[data-found="${current}"]`)?.scrollIntoView({ block: "center" })
  }, [current, query])
  const step = (by: 1 | -1) => setAt(found ? (current + by + found) % found : 0), running = status === "inProgress"
  return (
    <Pane label="Output of a command" beside={beside} inert={inert} wide={!!printout.wide} onWiden={screens.widen} onClose={screens.close} bar={<h2 className="strong cut">Output</h2>}>
      <div className="pane-top">
        <p className="ran mono"><span className="prompt" aria-hidden /><code>{visibleText(row.command)}</code></p>
        <div className="pane-line mono">
          <p className="outcome" role="status"><Sign state={commandSigns[status]} /><span className="state" data-state={status === "failed" ? "failed" : undefined}>{outcome}</span></p>
          {running && printout.stop && <Button className="bar-button" aria-disabled={row.status === "stopping"} onClick={printout.stop}>Stop</Button>}
          {text && <Copy text={text} label="Copy the output" />}
        </div>
        {text && (
          <SearchField label="Search the output" placeholder="Search the output" value={query} onChange={(value) => {
            setQuery(value)
            setAt(0)
          }} onKeyDown={(event) => {
            if (event.key === "Enter") step(event.shiftKey ? -1 : 1)
          }}>
            {query && <span className="quiet number" role="status">{found ? `${current + 1} of ${found}` : "None"}</span>}
            {found > 1 && <><IconButton className="small-button" label="Previous match" icon={ArrowUpIcon} tabIndex={0} onClick={() => step(-1)} /><IconButton className="small-button" label="Next match" icon={ArrowDownIcon} tabIndex={0} onClick={() => step(1)} /></>}
          </SearchField>
        )}
      </div>
      <section className="paper" ref={paper} tabIndex={0} aria-label="Output" onScroll={({ currentTarget: node }) => {
        end.current = node.scrollTop + node.clientHeight >= node.scrollHeight - 8
      }}>
        {note && <p className="quiet none">{note}</p>}
        {text ? <pre className="printout mono">{placed(pieces).map(({ item: { text: part, href, match }, place }) => {
          const shown = match === undefined ? part : <mark data-found={match} data-current={match === current || undefined}>{part}</mark>
          return href ? <Button key={place} className="link" onClick={() => follow(href)}>{shown}</Button> : <span key={place}>{shown}</span>
        })}</pre> : <p className="quiet none">{running ? "Nothing printed yet." : "The command printed nothing."}</p>}
      </section>
      {lines > 0 && <footer className="pane-foot small"><span className="number">{count(lines, "line")}</span></footer>}
    </Pane>
  )
}
