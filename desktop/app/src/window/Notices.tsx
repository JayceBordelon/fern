import { WarningCircleIcon, XIcon } from "@phosphor-icons/react"
import { IconButton } from "../parts/Button"
import { useStore } from "../state/use"
import { useApp } from "./app"
import "./notices.css"

// What went wrong and what helps.
export function Notices() {
  const app = useApp(), { session } = app, { error, blocked } = useStore(session.state)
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
    </>
  )
}
