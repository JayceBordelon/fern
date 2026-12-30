// What every screen stands in. It takes the place of the chat, or stands beside it. The agents stay in sight either way.
import { XIcon } from "@phosphor-icons/react"
import { useEffect, useRef, type ReactNode } from "react"
import { count } from "../../lib/words"
import { BarButton, IconButton } from "../../parts/Button"
import { useEdges, useValue } from "../../parts/hooks"
import { product } from "../../product"
import type { Screens } from "../../state/screens"
import { useApp } from "../../window/app"
import { Tally } from "../../window/Agents"
import { useEntrance, useNeighbor } from "./hooks"
import "./frame.css"

interface FrameProps {
  label: string
  // Beside the chat there is no room for the agents, and the chat has them.
  beside?: boolean
  // Another screen covers this one.
  inert?: boolean
  bar: ReactNode
  children: ReactNode
}

export function Frame({ label, beside = false, inert = false, bar, children }: FrameProps) {
  const { agents } = useApp(), busy = useValue(agents.running, ({ length }) => length > 0) && !beside, own = useRef<HTMLElement>(null)
  useNeighbor(own)
  return (
    <div className="panes screen" data-beside={beside || undefined} data-agents={busy || undefined} inert={inert}>
      <section className="chat" ref={own} role={beside ? "region" : "main"} aria-label={label}>
        <header className="bar" data-tauri-drag-region>{!beside && <span className="logo" role="img" aria-label={product} data-tauri-drag-region />}{bar}</header>
        {busy && <Tally />}
        {children}
      </section>
    </div>
  )
}

function take(screens: Screens, node: HTMLElement | null) {
  screens.focus = () => node?.focus({ focusVisible: false })
  return () => {
    screens.focus = () => {}
  }
}

// What scrolls in it. It takes the focus when the screen opens, so the arrow keys work at once.
export function Sheet({ label, children }: { label: string; children: ReactNode }) {
  const { screens } = useApp(), scroller = useRef<HTMLElement>(null), content = useRef<HTMLDivElement>(null)
  useEdges(scroller, content)
  useEntrance(scroller)
  useEffect(() => take(screens, scroller.current), [screens])
  return (
    <section className="sheet" ref={scroller} tabIndex={0} aria-label={label}>
      <div className="column" ref={content}>{children}</div>
    </section>
  )
}

// The permissions, questions and calls that Ask shows in the chat.
function useWaiting() {
  const { questions, session: { approvals, handoffs } } = useApp()
  const permissions = useValue(approvals.review, (review) => review?.rows.length ?? 0), asked = useValue(approvals.asked, ({ length }) => length)
  const calls = useValue(handoffs.card, (card) => (card?.ask ? 1 + card.waiting : 0)), agent = useValue(questions.state, ({ open }) => (open ? 1 : 0))
  return permissions + asked + calls + agent
}

// Leads back, and says how much in the chat waits for the user meanwhile. Beside the chat, that one says it itself.
export function Close({ alone = false, onClick }: { alone?: boolean; onClick: () => void }) {
  const waiting = useWaiting(), news = !alone && waiting > 0 && count(waiting, "question waits", "questions wait")
  if (alone) return <IconButton label="Close" keys="esc" icon={XIcon} tabIndex={0} onClick={onClick} />
  return (
    <>
      <span role="status" className="unseen">{news}</span>
      <BarButton label="Close" name={news ? "Close, " + news : "Close"} keys="esc" icon={XIcon} onClick={onClick}>
        {news && <span className="state mono" data-state="asks">{waiting}</span>}
      </BarButton>
    </>
  )
}
