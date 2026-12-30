import { PencilSimpleIcon, XIcon } from "@phosphor-icons/react"
import { composes } from "../lib/keys"
import { IconButton } from "../parts/Button"
import type { FollowUpRow } from "../state/followups"
import { useStore } from "../state/use"
import { useApp } from "./app"

// The messages that wait in the daemon until the Orchestrator can take them.
export function FollowUps() {
  const { queue } = useApp().session, { rows, title, status, canResume } = useStore(queue.state)
  return rows.length > 0 && (
    <section aria-label="Follow-ups">
      <div className="follow-head"><span className="strong">{title}</span><span className="quiet cut" role="status">{status}</span>
        {canResume && <button type="button" className="button" onClick={() => void queue.resume()}>Resume</button>}
      </div>
      <ul role="list">{rows.map((row) => <li key={row.id}>{row.draft === null ? <Waiting row={row} /> : <Editor id={row.id} draft={row.draft} />}</li>)}</ul>
    </section>
  )
}

function Waiting({ row: { id, text, note, can } }: { row: FollowUpRow }) {
  const app = useApp(), { queue } = app.session
  return (
    <div className="follow">
      <span className="cut" title={text}>{text}</span>{note && <span className="quiet small">{note}</span>}
      <span className="follow-end">
        {can.again && <button type="button" className="button" onClick={() => void queue.again(id)}>Send again</button>}
        {can.edit && <IconButton label="Edit the follow-up" icon={PencilSimpleIcon} side="top" onClick={() => void queue.edit(id)} />}
        {can.remove && <IconButton label="Remove the follow-up" icon={XIcon} side="top" onClick={() => app.confirmation.set({
          title: "Remove this follow-up?", text, act: "Remove", run: () => void queue.remove(id),
        })} />}
      </span>
    </div>
  )
}

function Editor({ id, draft }: { id: string; draft: string }) {
  const app = useApp(), { queue } = app.session
  const end = (act: Promise<boolean>) => void act.then((done) => done && app.focusField())
  return (
    <div className="follow">
      <textarea aria-label="Follow-up" rows={2} value={draft} ref={focus} onChange={({ target }) => queue.write(id, target.value)} onKeyDown={(event) => {
        if (composes(event.nativeEvent) || event.shiftKey || (event.key !== "Escape" && event.key !== "Enter")) return
        event.preventDefault()
        end(event.key === "Enter" ? queue.save(id) : queue.cancel(id))
      }} />
      <button type="button" className="button" onClick={() => end(queue.cancel(id))}>Cancel</button>
      <button type="button" className="button main" onClick={() => end(queue.save(id))}>Save</button>
    </div>
  )
}

const focus = (node: HTMLTextAreaElement | null) => node?.focus()
