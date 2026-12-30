import { useApp } from "../../window/app"
import { DotsThreeIcon } from "@phosphor-icons/react"
import { Menu } from "@base-ui/react/menu"
import type { Note } from "../../bridge/data"
import { Row } from "../parts/Rows"
import { aboutNote, against } from "./words"

// One note, with what can be done about it in a menu.
export const NoteRow = ({ note }: { note: Note }) => (
  <Row label={<span className={note.enabled === false ? "quiet" : undefined}>{note.text}</span>} note={<>{aboutNote(note)}{against(note)}<Quotes note={note} /></>}>
    <Actions note={note} />
  </Row>
)

function Actions({ note }: { note: Note }) {
  const { memory } = useApp().session
  return (
    <Menu.Root modal={false}>
      <Menu.Trigger className="icon-button" aria-label={"Actions for the note " + note.text}><DotsThreeIcon weight="bold" /></Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner align="end" sideOffset={6} className="above">
          {/* What opens instead of the row takes the focus itself. */}
          <Menu.Popup className="popup menu" finalFocus={() => memory.state.get().draft.id !== note.id}>
            <Menu.Item className="menu-item" onClick={() => memory.edit(note)}>Edit</Menu.Item>
            <Menu.Item className="menu-item" onClick={() => void memory.pause(note)}>{note.enabled === false ? "Resume" : "Pause"}</Menu.Item>
            {typeof note.helpful === "boolean" && <Menu.Item className="menu-item" onClick={() => void memory.clearRating(note)}>Clear rating</Menu.Item>}
            <Menu.Separator className="menu-line" />
            <Menu.Item className="menu-item" onClick={() => memory.remove(note)}>Delete…</Menu.Item>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  )
}

// The sentences behind it, as the user said them, and those that say otherwise.
export const Quotes = ({ note }: { note: Pick<Note, "for" | "against"> }) => (
  <>
    {(note.for ?? []).map(({ quote, at }) => <span key={at + quote} className="quote">You said “{quote}”</span>)}
    {(note.against ?? []).map(({ quote, at }) => <span key={at + quote} className="quote">You also said “{quote}”</span>)}
  </>
)
