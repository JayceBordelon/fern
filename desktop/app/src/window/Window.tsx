import { Tooltip } from "@base-ui/react/tooltip"
import { useEffect } from "react"
import { Guard } from "../parts/Guard"
import { LinkContext } from "../parts/Markdown"
import { Screens } from "../screens/Screens"
import type { App } from "../state/app"
import { useStore } from "../state/use"
import { AppContext } from "./app"
import { ChatView } from "./ChatView"
import { Confirm } from "./Confirm"
import { Earlier } from "./Earlier"
import { useShortcuts } from "./shortcuts"
import "./window.css"

export function Window({ app }: { app: App }) {
  const reading = useStore(app.chats.reading)
  useShortcuts(app)
  useLeaving(app)
  return (
    <AppContext value={app}>
      <LinkContext value={app.follow}>
        <Tooltip.Provider delay={500}>
          <div className="window"><Guard fallback={<Broken />}>
            {reading ? <Earlier key={reading.chat.run} reading={reading} /> : <ChatView />}
            <Screens /><Confirm />
          </Guard></div>
        </Tooltip.Provider>
      </LinkContext>
    </AppContext>
  )
}

// What only this window knows is saved before it closes. In the background, no message shows between the agents.
function useLeaving(app: App) {
  useEffect(() => {
    const gone = new AbortController(), { signal } = gone
    document.addEventListener("visibilitychange", () => {
      app.agents.setShown()
      if (document.hidden) app.leave()
    }, { signal })
    // Somebody can have signed out in a terminal or installed Zed meanwhile.
    addEventListener("focus", () => {
      void app.account.check()
      void app.editor.check()
    }, { signal })
    addEventListener("pagehide", () => app.leave(), { signal })
    return () => gone.abort()
  }, [app])
}

const Broken = () => (
  <main className="broken">
    <p role="alert">An error stopped this window. The daemon and the agents keep working.</p>
    <button type="button" className="button main" onClick={() => location.reload()}>Reload</button>
  </main>
)
