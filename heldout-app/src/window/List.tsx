import { CheckIcon, CircleHalfIcon, MagnifyingGlassIcon, NotePencilIcon, QuestionIcon, SidebarSimpleIcon, WarningCircleIcon } from "@phosphor-icons/react"
import { Menu } from "@base-ui/react/menu"
import { useStore } from "@app/state/use"
import { arrows } from "../lib/keys"
import { chatWords, span } from "../lib/words"
import { IconButton } from "../parts/Button"
import { useTime } from "../parts/hooks"
import { useApp } from "../state/app"
import type { Chat } from "../state/chat"
import { Group } from "./ModelMenu"
import "./list.css"

// Every chat, by project. What waits for the user stands out.
export function List() {
  const app = useApp(), all = useStore(app.chats), current = useStore(app.current)
  const projects = new Map<string, Chat[]>()
  for (const chat of all) {
    const { project } = chat.head.get()
    projects.set(project, [...(projects.get(project) ?? []), chat])
  }
  return (
    <aside className="list" aria-label="Chats">
      <div className="bar list-bar">
        <h1 className="strong">Heldout</h1>
        <IconButton label="Hide list" keys="⌘B" icon={SidebarSimpleIcon} onClick={app.toggleList} />
      </div>
      <div className="list-top">
        <button type="button" className="row" aria-current={!all.includes(current) || undefined} onClick={app.newChat}><NotePencilIcon />New chat<kbd>⌘N</kbd></button>
        <button type="button" className="row" onClick={() => app.palette.set(true)}><MagnifyingGlassIcon />Search<kbd>⌘K</kbd></button>
      </div>
      <nav className="list-chats" onKeyDown={(event) => arrows(event, ".chat")}>
        {[...projects].map(([project, chats]) => (
          <section key={project} aria-label={project}>
            <h2 className="quiet small strong">{project}</h2>
            <ul>{chats.map((chat) => <li key={chat.id}><Row chat={chat} current={chat === current} stop={chat === (all.includes(current) ? current : all[0])} /></li>)}</ul>
          </section>
        ))}
      </nav>
      <Appearance />
    </aside>
  )
}

const signs = { asks: QuestionIcon, failed: WarningCircleIcon, finished: CheckIcon }

function Row({ chat, current, stop }: { chat: Chat; current: boolean; stop: boolean }) {
  const app = useApp(), { title, state, ended, startedAt } = useStore(chat.head)
  const time = useTime(chat.time.beat, () => ended || span(chat.time.now() - startedAt)), Sign = signs[state as keyof typeof signs]
  return (
    <button type="button" className="row chat" aria-current={current ? "page" : undefined} tabIndex={stop ? 0 : -1} onClick={() => app.open(chat)}>
      <span className="cut">{title}</span>
      <span className="chat-state" data-state={state}>{Sign && <Sign size={14} />}{state && <span>{chatWords[state]}</span>}<span className="number">{time}</span></span>
    </button>
  )
}

const looks = { System: "system", Light: "light", Dark: "dark" } as const

function Appearance() {
  const { appearance } = useApp(), mode = useStore(appearance)
  const value = Object.entries(looks).find(([, look]) => look === mode)![0]
  return (
    <div className="list-foot">
      <Menu.Root modal={false}>
        <Menu.Trigger className="row"><CircleHalfIcon />Appearance<span className="quiet end">{value}</span></Menu.Trigger>
        <Menu.Portal>
          <Menu.Positioner side="top" align="start" sideOffset={6} className="above">
            <Menu.Popup className="popup menu"><Group label="Appearance" value={value} options={Object.keys(looks)} onChange={(name) => appearance.set(looks[name as keyof typeof looks])} /></Menu.Popup>
          </Menu.Positioner>
        </Menu.Portal>
      </Menu.Root>
    </div>
  )
}
