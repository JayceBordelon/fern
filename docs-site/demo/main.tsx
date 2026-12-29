// The live demo on the home page: the window of the app with the scripted session of its preview. It plays by itself, answers
// the question in the session after a while and starts again after the end. Nobody can reach into the window, so it never takes
// the focus or the keys of the page around it.
import { IconContext, PauseIcon, PlayIcon } from "@phosphor-icons/react"
import { useEffect, useRef, useState } from "react"
import { createRoot } from "react-dom/client"
import type { Appearance } from "@app/state/settings"
import { Store } from "@app/state/store"
import { useStore } from "@app/state/use"
import { begin } from "@heldout/preview/session"
import { Window } from "@heldout/window/Window"
import "@fontsource-variable/geist/wght.css"
import "@fontsource-variable/geist-mono/wght.css"
import "@heldout/base.css"
import "@heldout/preview/preview.css"
import "./demo.css"

// Seconds into the session: agents at work, and for a page without motion also one that needs the user.
const busy = 16, still = 30
// Milliseconds to read the question and the last message.
const reading = 6000, resting = 9000

const calm = matchMedia("(prefers-reduced-motion: reduce)")
const appearance = new Store<Appearance>("dark")
const session = (at: number) => begin({ chat: "run", at, pause: false }, appearance)

function Demo() {
  const [{ id, app, playback }, setSession] = useState(() => session(calm.matches ? still : busy))
  const [wanted, setWanted] = useState(!calm.matches), [seen, setSeen] = useState(true), node = useRef<HTMLDivElement>(null)
  const playing = useStore(playback.playing)
  useEffect(() => playback.start(), [playback])
  useEffect(() => playback.playing.set(wanted && seen), [playback, wanted, seen])
  useEffect(() => {
    const observer = new IntersectionObserver(([entry]) => setSeen(entry!.isIntersecting))
    observer.observe(node.current!)
    return () => observer.disconnect()
  }, [])
  // It stops for whoever asks for less motion while it plays, until they press Play.
  useEffect(() => {
    const change = () => { if (calm.matches) setWanted(false) }
    calm.addEventListener("change", change)
    return () => calm.removeEventListener("change", change)
  }, [])
  // The demo does what the user would do.
  useEffect(() => {
    const chat = app.current.get()
    let cancel = () => {}
    const answer = () => {
      const [question] = chat.questions.get()
      cancel()
      if (question) cancel = playback.later(reading, () => chat.send(question.options[0]!))
    }
    answer()
    const stops = [
      chat.questions.subscribe(answer),
      chat.head.subscribe(() => {
        if (chat.head.get().state === "finished") playback.later(resting, () => setSession(session(0)))
      }),
    ]
    return () => {
      cancel()
      for (const stop of stops) stop()
    }
  }, [app, playback])
  return (
    <div className="demo" ref={node} data-paused={!playing || undefined}>
      <div className="frame" inert>
        <div className="lights"><i /><i /><i /></div>
        <Window key={id} app={app} />
      </div>
      <button type="button" className="button" onClick={() => setWanted(!wanted)}>
        {wanted ? <PauseIcon /> : <PlayIcon />}<span>{wanted ? "Pause" : "Play"}<span className="unseen"> the demo</span></span>
      </button>
    </div>
  )
}

// The keys of the app work anywhere in its page, so none of them gets there.
addEventListener("keydown", (event) => event.stopPropagation(), true)

createRoot(document.getElementById("root")!).render(
  <IconContext value={{ size: 16, weight: "regular", "aria-hidden": true }}><Demo /></IconContext>,
)
