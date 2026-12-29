import { Tooltip } from "@base-ui/react/tooltip"
import { useStore } from "@app/state/use"
import { Palette } from "../palette/Palette"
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
        <div className="window"><ChatView key={chat.id} chat={chat} /><Palette /></div>
      </Tooltip.Provider>
    </AppContext>
  )
}
