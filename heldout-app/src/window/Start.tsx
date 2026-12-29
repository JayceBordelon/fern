import { ArrowUpLeftIcon, CaretDownIcon } from "@phosphor-icons/react"
import { Menu } from "@base-ui/react/menu"
import { useMemo } from "react"
import { useStore } from "@app/state/use"
import { Choices } from "../parts/Choices"
import { all } from "../state/all"
import { useApp } from "../state/app"
import type { Chat } from "../state/chat"
import { Composer } from "./Composer"
import "./start.css"

const examples = [
  "Find out why the test suite is slow and make it twice as fast.",
  "Add rate limits per API key, with tests and docs.",
  "Replace moment with date-fns everywhere and keep every date as it is.",
]

// A new chat: where the job happens, what to write, and what comes of it.
export function Start({ chat }: { chat: Chat }) {
  const app = useApp()
  // An example goes below what the user wrote, and takes the place of another example.
  function take(example: string) {
    const own = chat.draft.get().text.split("\n\n").filter((part) => !examples.includes(part))
    chat.draft.patch({ text: [...own, example].join("\n\n").trimStart() })
    app.focusField()
  }
  return (
    <div className="start">
      <div className="column">
        <h2>New job in <Project chat={chat} /></h2>
        <Composer chat={chat} placeholder="Describe what should change" onSend={() => {}} />
        <p className="quiet">The Orchestrator splits the job into tasks, starts an agent for each one and checks the work before it accepts it. It asks you when only you can decide.</p>
        <h3 className="small strong quiet">Examples</h3>
        <ul role="list">{examples.map((example) => (
          <li key={example}><button type="button" className="fold" onClick={() => take(example)}><ArrowUpLeftIcon />{example}</button></li>
        ))}</ul>
      </div>
    </div>
  )
}

function Project({ chat }: { chat: Chat }) {
  const chats = useStore(useApp().chats), heads = useStore(useMemo(() => all(chats.map(({ head }) => head)), [chats])), { project } = useStore(chat.head)
  const projects = [...new Set(heads.map((head) => head.project))]
  function choose(value: string) {
    chat.head.patch({ project: value })
    chat.draft.patch({ chosen: true })
  }
  return (
    <Menu.Root modal={false}>
      <Menu.Trigger className="project" aria-label={project + ", project of the job"}>{project}<CaretDownIcon size={14} /></Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner align="start" sideOffset={6} className="above">
          <Menu.Popup className="popup menu"><Choices label="Project" value={project} options={projects} onChange={choose} /></Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  )
}
