import { PencilSimpleIcon, XIcon } from "@phosphor-icons/react"
import { useRef } from "react"
import type { FollowUpRow } from "../../state/followups"
import { useStore } from "../../state/use"
import { useApp } from "../../window/app"
import { composes } from "../../lib/keys"
import { IconButton } from "../../parts/Button"
import { Button } from "../../parts/Button"
import { useNeighbor, useOpening } from "../parts/hooks"
import "./waiting.css"

// The messages that the Orchestrator has not got yet, above the message box. Without any, it takes no room.
export function Waiting({ signedOut }: {
  // Until somebody signs in, the daemon would refuse to go on.
  signedOut: boolean
}) {
  const { queue } = useApp().session, { rows, title, status, canResume } = useStore(queue.state), own = useRef<HTMLDivElement>(null)
  useNeighbor(own)
  return (
    <div className="queue" ref={own} role={title ? "region" : undefined} aria-label={title || undefined}>
      <div className="queue-top">
        {title && <h2 className="strong">{title}</h2>}
        <p role="status" className="quiet">{status}</p>
        {canResume && !signedOut && <Button onClick={() => void queue.resume()}>Resume</Button>}
      </div>
      {rows.length > 0 && <ul role="list">{rows.map((row, i) => <li key={row.id}>{row.draft === null ? <Message row={row} place={i + 1} /> : <Editor id={row.id} text={row.draft} place={i + 1} />}</li>)}</ul>}
    </div>
  )
}

function Message({ row: { id, text, note, can }, place }: { row: FollowUpRow; place: number }) {
  const { ask, session: { queue } } = useApp()
  return (
    <div className="queue-row">
      <span className="prompt" />
      <div className="queue-text"><p className="queue-said">{text}</p>{note && <p className="quiet">{note}</p>}</div>
      <span className="queue-end">
        {can.again && <Button aria-label={`Send again, follow-up ${place}`} onClick={() => void queue.again(id)}>Send again</Button>}
        {can.edit && <IconButton label="Edit" side="top" icon={PencilSimpleIcon} tabIndex={0} aria-label={`Edit follow-up ${place}`} onClick={() => void queue.edit(id)} />}
        {can.remove && <IconButton label="Remove" side="top" icon={XIcon} tabIndex={0} aria-label={`Remove follow-up ${place}`} onClick={() => ask("Remove this follow-up?", text, "Remove", () => queue.remove(id))} />}
      </span>
    </div>
  )
}

// The daemon holds the message back meanwhile. The keys are those of the message box.
function Editor({ id, text, place }: { id: string; text: string; place: number }) {
  const app = useApp(), { queue } = app.session, field = useOpening(), empty = !text.trim()
  // The user goes on writing.
  const end = (act: Promise<boolean>) => void act.then((done) => done && app.focusField())
  return (
    <div className="field">
      <div className="field-row">
        <span className="prompt" />
        <div className="grow" data-text={text}>
          <textarea ref={field} rows={1} maxLength={131_072} value={text} aria-label={`Edit follow-up ${place}`} onChange={(event) => queue.write(id, event.target.value)} onKeyDown={(event) => {
            if (composes(event.nativeEvent)) return
            const { key, shiftKey, repeat } = event
            if (key !== "Escape" && (key !== "Enter" || shiftKey)) return
            event.preventDefault()
            // The Enter that opened it can still be held.
            if (!repeat) end(key === "Escape" ? queue.cancel(id) : queue.save(id))
          }} />
        </div>
        <Button onClick={() => end(queue.cancel(id))}>Cancel</Button>
        <Button aria-disabled={empty} onClick={() => end(queue.save(id))}>Save</Button>
      </div>
    </div>
  )
}
