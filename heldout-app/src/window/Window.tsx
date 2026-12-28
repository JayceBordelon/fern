import { Tooltip } from "@base-ui/react/tooltip"
import { SidebarSimpleIcon } from "@phosphor-icons/react"
import { useEffect, useRef } from "react"
import { useStore } from "@app/state/use"
import { Palette } from "../palette/Palette"
import { Panel } from "../panel/Panel"
import { IconButton } from "../parts/Button"
import { useWidth } from "../parts/hooks"
import { AppContext, narrow, useApp, type App } from "../state/app"
import type { Chat } from "../state/chat"
import { Conversation, useFollower } from "./Conversation"
import { Dock } from "./Dock"
import { List } from "./List"
import { useShortcuts } from "./shortcuts"
import { Start } from "./Start"
import "./window.css"

export function Window({ app }: { app: App }) {
  return (
    <AppContext value={app}>
      <Tooltip.Provider delay={500}><Panes /></Tooltip.Provider>
    </AppContext>
  )
}

function Panes() {
  const app = useApp(), box = useRef<HTMLDivElement>(null), width = useWidth(box), chat = useStore(app.current), wanted = useStore(app.listShown)
  const { view } = useStore(chat.panel), open = view && chat.agents.get(view.agent) ? view : null
  useStore(app.panelWidth)
  const fits = width >= narrow, listShown = wanted && (fits || !open)
  useEffect(() => void (app.fits = fits), [app, fits])
  useEffect(() => {
    if (!open) app.returnFocus()
  }, [app, !open])
  useShortcuts()
  return (
    <div ref={box} className="window" data-list={listShown || undefined}>
      {listShown && <List />}
      <Center key={chat.id} chat={chat} listShown={listShown} panelShown={!!open} />
      <Palette />
      {open && width > 0 && <Panel chat={chat} view={open} size={app.panelSize(width, listShown)} />}
    </div>
  )
}

function Center({ chat, listShown, panelShown }: { chat: Chat; listShown: boolean; panelShown: boolean }) {
  const app = useApp(), { title, project } = useStore(chat.head), agents = useStore(chat.agents.list), [follower, setFollower] = useFollower()
  const kept = useStore(app.chats).includes(chat)
  return (
    <main className="center">
      <header className="bar">
        {!listShown && <IconButton label="Show list" keys="⌘B" icon={SidebarSimpleIcon} onClick={app.toggleList} />}
        <h1 className="strong cut">{title}</h1>{kept && <span className="quiet cut">{project}</span>}
        {!panelShown && agents.length > 1 && <IconButton label="Show panel" keys="⌘J" icon={SidebarSimpleIcon} mirrored onClick={app.togglePanel} className="last" />}
      </header>
      {kept ? <><Conversation chat={chat} onFollower={setFollower} /><Dock chat={chat} follower={follower} /></> : <Start chat={chat} />}
    </main>
  )
}
