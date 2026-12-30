// What stands around the app in the browser: a list of all there is to see, and for each of it a bar and the window on a plain desk.
import { ArrowCounterClockwiseIcon, ListIcon, PauseIcon, PlayIcon } from "@phosphor-icons/react"
import { useEffect, useState } from "react"
import { pageTimers } from "@app/lib/clock"
import type { Appearance } from "@app/state/settings"
import type { Store } from "@app/state/store"
import { useStore } from "@app/state/use"
import { Window } from "@app/window/Window"
import { read } from "./address"
import { outside } from "./screens/made"
import { play, start } from "./screens/play"
import { StartPage } from "./StartPage"
import "./preview.css"

const bare = () => location.hash.length < 3

export function Preview({ appearance }: { appearance: Store<Appearance> }) {
  const [listed, setListed] = useState(bare)
  useEffect(() => {
    const changed = () => setListed(bare())
    addEventListener("hashchange", changed)
    return () => removeEventListener("hashchange", changed)
  }, [])
  return listed ? <StartPage appearance={appearance} /> : <Desk appearance={appearance} />
}

function Desk({ appearance }: { appearance: Store<Appearance> }) {
  const [now, setNow] = useState(() => start(read(), appearance)), { session, scene } = now, { app, playback } = session
  const playing = useStore(playback.playing), slow = useStore(playback.slow), news = useStore(outside)
  useEffect(() => playback.start(), [playback])
  useEffect(() => play(session, scene), [session, scene])
  useEffect(() => {
    const changed = () => setNow(start(read(), appearance))
    addEventListener("hashchange", changed)
    return () => removeEventListener("hashchange", changed)
  }, [appearance])
  useEffect(() => (news ? pageTimers.later(5000, () => outside.set("")) : undefined), [news])

  function restart() {
    const next = start({ ...read(), at: 0 }, appearance)
    next.session.playback.slow.set(slow)
    setNow(next)
  }
  return (
    <div className="desk" data-paused={!playing || undefined} style={{ "--pace": slow ? 2 : 1 }}>
      <header className="preview-bar" aria-label="Preview">
        <a href="#/"><ListIcon />All screens</a>
        <span role="status">{news || "Preview with a scripted session"}</span>
        <button type="button" onClick={() => playback.playing.set(!playing)}>{playing ? <PauseIcon /> : <PlayIcon />}{playing ? "Pause" : "Play"}</button>
        <button type="button" onClick={restart}><ArrowCounterClockwiseIcon />Restart</button>
        <button type="button" aria-pressed={slow} onClick={() => playback.slow.set(!slow)}>Half speed</button>
      </header>
      <div className="frame" data-lights style={{ maxWidth: scene?.width }}>
        <div className="lights" aria-hidden><i /><i /><i /></div>
        <Window key={session.id} app={app} />
      </div>
    </div>
  )
}
