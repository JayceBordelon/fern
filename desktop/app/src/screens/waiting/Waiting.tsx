import { ArrowUUpLeftIcon, PencilSimpleIcon, XIcon } from "@phosphor-icons/react"
import { useEffect, useRef, type RefObject } from "react"
import type { FollowUpRow, JoinView } from "../../state/followups"
import { useStore } from "../../state/use"
import { useApp } from "../../window/app"
import { composes } from "../../lib/keys"
import { Button, IconButton } from "../../parts/Button"
import { useNeighbor, useOpening } from "../parts/hooks"
import "./waiting.css"

// The messages that the Orchestrator has not got yet, above the message box. Without any, it takes no room.
export function Waiting({ signedOut }: {
  // Until somebody signs in, the daemon would refuse to go on.
  signedOut: boolean
}) {
  const { queue } = useApp().session, { rows, title, status, canResume, joins, join } = useStore(queue.state), own = useRef<HTMLDivElement>(null)
  useNeighbor(own)
  return (
    <div className="queue" ref={own} role={title ? "region" : undefined} aria-label={title || undefined}>
      <div className="queue-top">
        {title && <h2 className="strong">{title}</h2>}
        <p role="status" className="quiet">{status}</p>
        {joins && !signedOut && <Button aria-label={joins === "Join both" ? "Join both follow-ups" : "Join follow-ups"} onClick={() => void queue.startJoin()}>{joins}</Button>}
        {(join?.stage === "picking" || join?.stage === "writing") && <Button aria-label="Cancel the join" onClick={() => void queue.leaveJoin()}>Cancel</Button>}
        {join?.stage === "picking" && <Button aria-disabled={join.count < 2} onClick={() => void queue.joinPicked()}>Join {join.count}</Button>}
        {canResume && !signedOut && <Button onClick={() => void queue.resume()}>Resume</Button>}
      </div>
      <div role="status">{join?.stage === "failed" && <p className="queue-failed"><span>Not joined. {join.reason}</span><IconButton label="Close" side="top" icon={XIcon} tabIndex={0} aria-label="Close the message about the join" onClick={() => void queue.leaveJoin()} /></p>}</div>
      {rows.length > 0 && <ul role="list">{rows.map((row, i) => <li key={row.id}>{row.draft === null ? <Message row={row} place={i + 1} /> : <Editor id={row.id} text={row.draft} place={i + 1} />}</li>)}</ul>}
      {join?.stage === "ready" && <Joined join={join} />}
    </div>
  )
}

function Message({ row: { id, text, note, can, picked }, place }: { row: FollowUpRow; place: number }) {
  const { ask, session: { queue } } = useApp()
  const said = <span className="queue-text"><span className="queue-said">{text}</span>{note && <span className="quiet">{note}</span>}</span>
  if (picked !== null) return <label className="queue-row"><input type="checkbox" checked={picked} onChange={({ target }) => queue.pick(id, target.checked)} />{said}</label>
  return (
    <div className="queue-row">
      <span className="prompt" />
      {said}
      <span className="queue-end">
        {can.again && <Button aria-label={`Send again, follow-up ${place}`} onClick={() => void queue.again(id)}>Send again</Button>}
        {can.split && <IconButton label="Undo the join" side="top" icon={ArrowUUpLeftIcon} tabIndex={0} aria-label={`Undo the join of follow-up ${place}`} onClick={() => void queue.split(id)} />}
        {can.edit && <IconButton label="Edit" side="top" icon={PencilSimpleIcon} tabIndex={0} aria-label={`Edit follow-up ${place}`} onClick={() => void queue.edit(id)} />}
        {can.remove && <IconButton label="Remove" side="top" icon={XIcon} tabIndex={0} aria-label={`Remove follow-up ${place}`} onClick={() => ask("Remove this follow-up?", text, "Remove", () => queue.remove(id))} />}
      </span>
    </div>
  )
}

// The daemon holds the message back meanwhile.
function Editor({ id, text, place }: { id: string; text: string; place: number }) {
  const app = useApp(), { queue } = app.session, field = useOpening()
  // The user goes on writing.
  const end = (act: Promise<boolean>) => void act.then((done) => done && app.focusField())
  return <Field field={field} text={text} name={`Edit follow-up ${place}`} write={(next) => queue.write(id, next)} leave="Cancel" onLeave={() => end(queue.cancel(id))} take="Save" onTake={() => end(queue.save(id))} />
}

// One message for several, which stay in the list above until the user takes it.
function Joined({ join: { count, model, text } }: { join: Extract<JoinView, { stage: "ready" }> }) {
  const app = useApp(), { queue } = app.session, field = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    // The user can write something else meanwhile.
    if (document.activeElement === document.body || document.activeElement?.closest(".queue")) field.current?.focus()
  }, [])
  return (
    <section aria-label="Joined text">
      <p className="quiet queue-about">{model} made one message of {count} follow-ups. Edit it if something is wrong or missing.</p>
      <Field field={field} text={text} name="Joined text" write={(next) => queue.writeJoin(next)} leave="Keep the originals" onLeave={() => void queue.leaveJoin().then(app.focusField)}
        take="Use this text" onTake={() => void queue.takeJoin().then((done) => done && app.focusField())} />
    </section>
  )
}

interface FieldProps {
  field: RefObject<HTMLTextAreaElement | null>
  text: string
  name: string
  write: (text: string) => void
  leave: string
  onLeave: () => void
  take: string
  onTake: () => void
}

// The keys are those of the message box.
function Field({ field, text, name, write, leave, onLeave, take, onTake }: FieldProps) {
  return (
    <div className="field">
      <div className="field-row">
        <span className="prompt" />
        <div className="grow" data-text={text}>
          <textarea ref={field} rows={1} maxLength={131_072} value={text} aria-label={name} onChange={(event) => write(event.target.value)} onKeyDown={(event) => {
            if (composes(event.nativeEvent)) return
            const { key, shiftKey, repeat } = event
            if (key !== "Escape" && (key !== "Enter" || shiftKey)) return
            event.preventDefault()
            // The Enter that opened it can still be held.
            if (!repeat) (key === "Escape" ? onLeave : onTake)()
          }} />
        </div>
        <Button onClick={onLeave}>{leave}</Button>
        <Button aria-disabled={!text.trim()} onClick={onTake}>{take}</Button>
      </div>
    </div>
  )
}
