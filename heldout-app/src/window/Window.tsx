import { Tooltip } from "@base-ui/react/tooltip"
import { useStore } from "@app/state/use"
import { Palette } from "../palette/Palette"
import { Guard } from "../parts/Guard"
import { AppContext, type App } from "../state/app"
import { ChatView } from "./ChatView"
import { useShortcuts } from "./shortcuts"
import "./window.css"

export function Window({ app }: { app: App }) {
  const chat = useStore(app.current)
  useShortcuts(app)
  return (
    <AppContext value={app}>
      <Tooltip.Provider delay={500}>
        <div className="window"><Guard fallback={<Broken />}><ChatView key={chat.id} chat={chat} /><Palette /></Guard></div>
      </Tooltip.Provider>
    </AppContext>
  )
}

const Broken = () => (
  <main className="broken">
    <p role="alert">An error stopped this window.</p>
    <button type="button" className="button main" onClick={() => location.reload()}>Reload</button>
  </main>
)
