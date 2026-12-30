import { FileTextIcon, WarningCircleIcon, XIcon } from "@phosphor-icons/react"
import { IconButton } from "../parts/Button"
import { useStore } from "../state/use"
import { useApp } from "./app"
import "./notices.css"

// What went wrong and what helps, and a file that the Orchestrator wants to be read.
export function Notices() {
  const app = useApp(), { session, viewer } = app, { error, blocked } = useStore(session.state), { offer } = useStore(viewer.state)
  return (
    <>
      <div role="alert">
        {error && <p className="notice" data-kind="error"><WarningCircleIcon /><span>{error}</span><IconButton label="Close this message" icon={XIcon} side="top" onClick={() => {
          session.state.patch({ error: "" })
          app.focusField()
        }} /></p>}
        {blocked && (
          <div className="notice" data-kind="error">
            <WarningCircleIcon />
            <div>
              <p>{blocked.message}</p>
              {blocked.agents.length > 0 && <ul role="list" className="quiet small">{blocked.agents.map(({ id, title, state }) => <li key={id}>{title}, {state}</li>)}</ul>}
            </div>
            {blocked.offers.map(({ label, run }) => <button key={label} type="button" className="button" onClick={run}>{label}</button>)}
          </div>
        )}
      </div>
      <div role="status">
        {offer && <p className="notice"><FileTextIcon /><span>{offer.label} is ready to read.</span>
          <button type="button" className="button" onClick={() => void viewer.accept()}>Open</button>
          <button type="button" className="button" onClick={() => {
            viewer.decline()
            app.focusField()
          }}>Not now</button>
        </p>}
      </div>
    </>
  )
}
