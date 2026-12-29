import { MagnifyingGlassIcon } from "@phosphor-icons/react"
import { Autocomplete } from "@base-ui/react/autocomplete"
import { Dialog } from "@base-ui/react/dialog"
import { useMemo, useRef, useState } from "react"
import { flushSync } from "react-dom"
import { useStore } from "@app/state/use"
import { chatWords, span } from "../lib/words"
import { useValue } from "../parts/hooks"
import { all } from "../state/all"
import { useApp } from "../state/app"
import type { Chat } from "../state/chat"
import { entries, find, type Entry, type Group } from "./entries"
import "./palette.css"

// Finds chats and actions.
export function Palette() {
  const { palette } = useApp(), shown = useStore(palette), moved = useRef(false)
  // First the palette goes, then its choice happens. So the focus can go where the choice leads.
  function choose({ moves, run }: Entry) {
    moved.current = moves
    flushSync(() => palette.set(false))
    run()
  }
  return (
    <Dialog.Root open={shown} onOpenChange={(open) => {
      moved.current = false
      palette.set(open)
    }}>
      <Dialog.Portal>
        <Dialog.Backdrop className="veil" />
        <Dialog.Popup className="popup palette" aria-label="Search" finalFocus={() => !moved.current}><Find onChoose={choose} /></Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

function Find({ onChoose }: { onChoose: (entry: Entry) => void }) {
  const app = useApp(), [text, setText] = useState("")
  const chats = useStore(app.chats), heads = useStore(useMemo(() => all(chats.map(({ head }) => head)), [chats])), look = useStore(app.appearance)
  const replies = useValue(useStore(app.current).conversation.status, ({ canStop }) => canStop)
  const groups = useMemo(() => find(entries(app, { chats, heads, replies, look }), text), [app, chats, heads, replies, look, text])
  return (
    <Autocomplete.Root inline open items={groups} filter={null} value={text} onValueChange={setText} autoHighlight="always" keepHighlight>
      <label className="palette-field">
        <MagnifyingGlassIcon />
        <Autocomplete.Input aria-label="Search" placeholder="Find a chat or an action" spellCheck={false} />
        <kbd>esc</kbd>
      </label>
      <Autocomplete.Empty><p className="quiet palette-none">Nothing found for “{text}”.</p></Autocomplete.Empty>
      {/* A click beside an entry leaves the focus in the field. */}
      <Autocomplete.List className="palette-list" aria-label="Results" onMouseDown={(event) => event.preventDefault()}>
        {({ label, items }: Group) => (
          <Autocomplete.Group key={label} items={items}>
            <Autocomplete.GroupLabel className="popup-label">{label}</Autocomplete.GroupLabel>
            <Autocomplete.Collection>
              {(entry: Entry) => <Row key={entry.key} entry={entry} onChoose={onChoose} />}
            </Autocomplete.Collection>
          </Autocomplete.Group>
        )}
      </Autocomplete.List>
    </Autocomplete.Root>
  )
}

function Row({ entry, onChoose }: { entry: Entry; onChoose: (entry: Entry) => void }) {
  const { label, icon: Icon, chat, keys } = entry
  return (
    <Autocomplete.Item value={entry} className="palette-row" onClick={() => onChoose(entry)}>
      <Icon /><span className="palette-name cut">{label}</span>{chat && <About chat={chat} />}{keys && <kbd>{keys}</kbd>}
    </Autocomplete.Item>
  )
}

// The project of a chat, how it stands, and since when.
function About({ chat: { head, time } }: { chat: Chat }) {
  const { project, state, ended } = useStore(head), since = useValue(time.beat, (ms) => ended || span(ms))
  return (
    <>
      <span className="quiet small cut">{project}</span>
      <span className="palette-state small">{state && <span data-state={state}>{chatWords[state]}</span>}<span className="quiet number">{since}</span></span>
    </>
  )
}
