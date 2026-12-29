// A plain window without a design. It proves that the bridge, the stores and the streaming work, and the screens of
// the new design replace all of `src/window/`. `src/parts/` stays.
import { useEffect } from "react"
import { LinkContext } from "../parts/Markdown"
import { product } from "../product"
import type { App } from "../state/app"
import { useStore } from "../state/use"
import { Agents } from "./Agents"
import { AppContext, useApp } from "./app"
import { Composer } from "./Composer"
import { Conversation } from "./Conversation"
import { Decisions } from "./Decisions"
import { FileView } from "./FileView"

export function Window({ app }: { app: App }) {
  useEffect(() => {
    const gone = new AbortController(), { signal } = gone
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !event.defaultPrevented && !event.isComposing && app.session.escape(event.repeat)) event.preventDefault()
    }, { signal })
    document.addEventListener("visibilitychange", () => {
      app.agents.setShown()
      if (document.hidden) app.leave()
    }, { signal })
    addEventListener("pagehide", () => app.leave(), { signal })
    return () => gone.abort()
  }, [app])
  return (
    <AppContext value={app}>
      <LinkContext value={app.follow}>
        <Head />
        <main>
          <Conversation />
          <Decisions />
          <Composer />
        </main>
        <Agents />
        <FileView />
      </LinkContext>
    </AppContext>
  )
}

function Head() {
  const { session, agents } = useApp(), { online, run, workspace, folderLocked } = useStore(session.state), live = useStore(agents.connection)
  return (
    <header>
      <h1>{product}</h1>
      <p role="status" id="connection">{online ? "Connected" : "Offline"} · agents {live}{run && " · " + run}</p>
      <button type="button" disabled={folderLocked} onClick={session.chooseWorkspace}>{workspace ?? "Choose a folder"}</button>
      <button type="button" onClick={session.restart}>New session</button>
    </header>
  )
}
