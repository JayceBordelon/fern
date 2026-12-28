// What stands around the app in the browser: a bar for the scripted session, and the window on a plain desk.
import { ArrowCounterClockwiseIcon, PauseIcon, PlayIcon } from "@phosphor-icons/react"
import { useEffect, useState } from "react"
import type { Appearance } from "@app/state/settings"
import type { Store } from "@app/state/store"
import { useStore } from "@app/state/use"
import { Window } from "../window/Window"
import { follow, read, show } from "./address"
import { begin } from "./session"
import "./preview.css"

export function Preview({ appearance }: { appearance: Store<Appearance> }) {
  const [session, setSession] = useState(() => begin(read(), appearance)), { app, playback } = session
  const playing = useStore(playback.playing), slow = useStore(playback.slow)
  useEffect(() => playback.start(), [playback])
  useEffect(() => follow(app), [app])
  useEffect(() => {
    const changed = () => (read().at === undefined ? show(app, read()) : setSession(begin(read(), appearance)))
    addEventListener("hashchange", changed)
    return () => removeEventListener("hashchange", changed)
  }, [app, appearance])

  function restart() {
    const next = begin({ ...read(), at: 0 }, appearance)
    next.playback.slow.set(slow)
    setSession(next)
  }
  return (
    <div className="desk" data-paused={!playing || undefined} style={{ "--pace": slow ? 2 : 1 } as object}>
      <div className="preview-bar" role="toolbar" aria-label="Preview">
        <span>Preview with a scripted session</span>
        <button type="button" onClick={() => playback.playing.set(!playing)}>{playing ? <PauseIcon /> : <PlayIcon />}{playing ? "Pause" : "Play"}</button>
        <button type="button" onClick={restart}><ArrowCounterClockwiseIcon />Restart</button>
        <button type="button" aria-pressed={slow} onClick={() => playback.slow.set(!slow)}>Half speed</button>
      </div>
      <div className="frame">
        <div className="lights" aria-hidden><i /><i /><i /></div>
        <Window key={session.id} app={app} />
      </div>
    </div>
  )
}
