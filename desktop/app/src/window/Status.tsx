import { clientName } from "../lib/models"
import { product } from "../product"
import { useValue } from "../parts/hooks"
import { useStore } from "../state/use"
import { useApp } from "./app"

// What the Orchestrator does at this moment and for how long, or what the daemon said last, or why no agent starts.
export function Status() {
  const { session, agents, confirmation } = useApp(), { phase, label, elapsed, metrics, silent } = useStore(session.conversation.status), { receipt, driver } = useStore(session.state)
  const paused = useValue(agents.outline, (outline) => outline?.paused && outline.all.some(({ state }) => state === "queued") ? "No agent starts. " + outline.paused : "")
  const client = clientName(driver, product), news = receipt || paused
  return (
    <>
      {/* Every tool call changes the label, which is too much to hear. */}
      <span role="status" className="unseen">{phase ? "Working" : news}</span>
      {phase ? <><span className="cut">{label}</span><span className="quiet number">{elapsed}</span><span className="quiet cut metrics">{metrics}</span></> : <span className="quiet cut" title={news} aria-hidden>{news}</span>}
      {silent && <button type="button" className="button restart" onClick={() => confirmation.set({
        title: "Restart " + client + "?", text: "This ends the current reply. The chat stays, and the agents keep working.", act: "Restart", run: () => void session.replace(),
      })}>Restart {client}</button>}
    </>
  )
}
