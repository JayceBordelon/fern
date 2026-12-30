import { Tooltip } from "@base-ui/react/tooltip"
import { useEffect } from "react"
import { Palette } from "../palette/Palette"
import { Confirm } from "../parts/Confirm"
import { Guard } from "../parts/Guard"
import { LinkContext } from "../parts/Markdown"
import { Screens } from "../screens/Screens.tsx"
import { SignIn } from "../screens/SignIn"
import type { App } from "../state/app"
import { useStore } from "../state/use"
import { AppContext } from "./app"
import { ChatView } from "./ChatView"
import { Earlier } from "./Earlier"
import { useShortcuts } from "./shortcuts"
import "./window.css"

export function Window({ app }: { app: App }) {
  const reading = useStore(app.chats.reading), signedIn = useStore(app.signedIn)
  useShortcuts(app)
  useLeaving(app)
  return (
    <AppContext value={app}>
      <LinkContext value={app.follow}>
        <Tooltip.Provider delay={500}>
          <div className="window"><Guard fallback={<Broken />}>
            {!signedIn ? <SignIn /> : reading ? <Earlier key={reading.chat.run} reading={reading} /> : <ChatView />}
            <Screens /><Palette /><Confirm store={app.confirmation} />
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
    addEventListener("focus", () => void app.checkSignIn(), { signal })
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
