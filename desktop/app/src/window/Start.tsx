import { ArrowUpLeftIcon, CaretDownIcon, FolderOpenIcon } from "@phosphor-icons/react"
import { Menu } from "@base-ui/react/menu"
import { product } from "../product"
import { Choices } from "../parts/Choices"
import { useValue } from "../parts/hooks"
import { SignIn } from "../screens/welcome/SignIn"
import { folderName } from "../state/session"
import { useStore } from "../state/use"
import { useApp } from "./app"
import { Composer } from "./Composer"
import { Notices } from "./Notices"
import { Status } from "./Status"
import "./start.css"

const examples = [
  "Find out why the test suite is slow and make it twice as fast.",
  "Add rate limits per API key, with tests and docs.",
  "Replace moment with date-fns everywhere and keep every date as it is.",
]

// A chat without a message. Before the first answer of the daemon, there is nothing to show yet, and what it is waiting for or
// what went wrong stands above the message box.
export function Start() {
  const app = useApp(), { composer, state } = app.session, signedOut = useValue(app.account.state, ({ email }) => email === null), { run, error, blocked, receipt } = useStore(state)
  // An example goes below what the user wrote. Another one takes its place.
  function take(example: string) {
    const own = composer.text.get().split("\n\n").filter((part) => !examples.includes(part))
    composer.type([...own, example].join("\n\n").trimStart())
    app.focusField()
  }
  if (!run && !error && !blocked && !receipt) return null
  return (
    <div className="start">
      <div className="column">
        <h2>New job in <Folder /></h2>
        <div className="start-news"><Notices /><div className="mono status"><Status /></div></div>
        {signedOut ? <SignIn /> : <Composer placeholder="Describe the job" />}
        <p className="quiet">The Orchestrator splits the job into tasks, starts an agent for each one and checks the work before it accepts it. It asks you when only you can decide.</p>
        {!signedOut && <>
          <h3 className="small strong quiet">Examples</h3>
          <ul role="list">{examples.map((example) => (
            <li key={example}><button type="button" className="fold" onClick={() => take(example)}><ArrowUpLeftIcon />{example}</button></li>
          ))}</ul>
        </>}
        <Translated />
      </div>
    </div>
  )
}

// Rosetta runs the app for Intel on a Mac with Apple silicon.
function Translated() {
  const { settings } = useApp(), { shown, problem } = useStore(settings.translated)
  return shown && <p className="quiet small">{problem || "This is the Intel version of " + product + "."} {!problem && <button type="button" className="link" onClick={() => void settings.downloadNative()}>Get the one for Apple silicon</button>}</p>
}

// The folder of the job: one from another chat, or any other.
function Folder() {
  const { chats, session } = useApp(), list = useStore(chats.list), { workspace, folderLocked } = useStore(session.state), name = folderName(workspace)
  const folders = [...new Set([workspace, ...(list ?? []).map((chat) => chat.workspace)])].flatMap((path) => (path ? [{ value: path, label: folderName(path) ?? path }] : []))
  return (
    <Menu.Root modal={false}>
      <Menu.Trigger className="project" disabled={folderLocked} title={workspace ?? undefined} aria-label={name ? name + ", folder of the job" : "Choose a folder for the job"}>{name ?? "a folder"}<CaretDownIcon size={14} /></Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner align="start" sideOffset={6} className="above">
          <Menu.Popup className="popup menu">
            {folders.length > 0 && <><Choices label="Folder" value={workspace ?? ""} options={folders} onChange={(path) => void session.setWorkspace(path)} /><Menu.Separator className="menu-line" /></>}
            <Menu.Item className="menu-item" onClick={() => void session.chooseWorkspace()}><FolderOpenIcon />Choose another folder</Menu.Item>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  )
}
