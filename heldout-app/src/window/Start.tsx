import { ArrowUpLeftIcon, CaretDownIcon } from "@phosphor-icons/react"
import { Menu } from "@base-ui/react/menu"
import { useStore } from "@app/state/use"
import { useApp } from "../state/app"
import type { Chat } from "../state/chat"
import { Composer } from "./Composer"
import { Group } from "./ModelMenu"
import { Notice } from "./Notice"
import "./start.css"

const examples = [
  "Find out why the test suite is slow and make it twice as fast.",
  "Add rate limits per API key, with tests and docs.",
  "Replace moment with date-fns everywhere and keep every date as it is.",
]

// A new chat: where the job happens, what to write, and what comes of it.
export function Start({ chat }: { chat: Chat }) {
  const app = useApp()
  return (
    <div className="start">
      <div className="column">
        <h2>New job in <Project chat={chat} /></h2>
        <Composer chat={chat} placeholder="Describe what should change" onSend={() => {}} />
        <p className="quiet">The Orchestrator splits the job into tasks, starts an agent for each one and checks the work before it accepts it. It asks you when only you can decide.</p>
        <h3 className="small strong quiet">Examples</h3>
        <ul>{examples.map((example) => (
          <li key={example}><button type="button" className="fold" onClick={() => {
            chat.draft.set(example)
            app.focusField()
          }}><ArrowUpLeftIcon />{example}</button></li>
        ))}</ul>
      </div>
      <div className="column"><Notice /></div>
    </div>
  )
}

function Project({ chat }: { chat: Chat }) {
  const app = useApp(), chats = useStore(app.chats), { project } = useStore(chat.head)
  const projects = [...new Set(chats.map(({ head }) => head.get().project))]
  return (
    <Menu.Root modal={false}>
      <Menu.Trigger className="project" aria-label={"Project: " + project}>{project}<CaretDownIcon size={14} /></Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner align="start" sideOffset={6} className="above">
          <Menu.Popup className="popup menu"><Group label="Project" value={project} options={projects} onChange={(project) => chat.head.patch({ project })} /></Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  )
}
