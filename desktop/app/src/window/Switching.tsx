import { modelName } from "../lib/models"
import { Button } from "../parts/Button"
import { useStore } from "../state/use"
import { useApp } from "./app"

// The change to another model, from the choice until that one leads. Without one, it takes no room.
export function Switching() {
  const app = useApp(), { session } = app, { switching } = useStore(session.state)
  const end = (act: () => Promise<void>) => {
    void act()
    app.focusField()
  }
  const from = modelName(switching?.from), to = modelName(switching?.to)
  const text = !switching ? "" : {
    asks: `Checking whether ${to} can start…`,
    waits: `${to} takes over after this turn, with a briefing from ${from}.`,
    writes: `${from} writes a briefing for ${to}…`,
    starts: `${to} starts…`,
  }[switching.state]
  return (
    <div className="switching">
      <p role="status">{text}</p>
      {switching?.state === "waits" && <Button aria-label="Stop this turn and switch now" onClick={() => end(session.hurrySwitch)}>Switch now</Button>}
      {switching?.state === "writes" && <Button aria-label="Skip the briefing" onClick={() => end(session.hurrySwitch)}>Skip</Button>}
      {switching && switching.state !== "asks" && <Button aria-label={"Cancel the change to " + to} onClick={() => end(session.cancelSwitch)}>Cancel</Button>}
    </div>
  )
}
