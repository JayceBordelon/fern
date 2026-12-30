import type { ViewerState } from "../../state/viewer"
import { useStore } from "../../state/use"
import { useApp } from "../../window/app"
import { Button } from "../../parts/Button"

export const offers = (offer: ViewerState["offer"]) => (offer ? `The Orchestrator wants to show you ${offer.label}.` : "")

// A file that the Orchestrator would like to show while the user writes, in a window without room for both. An open file says
// it at its top instead.
export function Offer({ shown }: { shown: boolean }) {
  const app = useApp(), { viewer } = app, { offer } = useStore(viewer.state)
  // The user goes on writing.
  function decline() {
    viewer.decline()
    app.focusField()
  }
  return (
    <>
      <p role="status" className="unseen">{offers(offer)}</p>
      {offer && shown && (
        <div className="popup offer">
          <p>{offers(offer)}</p>
          <Button onClick={decline}>Not now</Button>
          <Button className="button main" onClick={() => void viewer.accept()}>Show</Button>
        </div>
      )}
    </>
  )
}
