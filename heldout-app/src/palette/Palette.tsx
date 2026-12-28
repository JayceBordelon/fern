import { MagnifyingGlassIcon } from "@phosphor-icons/react"
import { Dialog } from "@base-ui/react/dialog"
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react"
import { flushSync } from "react-dom"
import { useStore } from "@app/state/use"
import { useApp } from "../state/app"
import { entries, find, type Entry } from "./entries"
import "./palette.css"

// Finds chats, agents and actions by their name.
export function Palette() {
  const { palette } = useApp(), open = useStore(palette), moved = useRef(false)
  // First the palette goes, then its choice happens. So the focus can go where the choice leads.
  function choose({ moves, run }: Entry) {
    moved.current = moves
    flushSync(() => palette.set(false))
    run()
  }
  return (
    <Dialog.Root open={open} onOpenChange={(open) => {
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
  const app = useApp(), [text, setText] = useState(""), [at, setAt] = useState(0), id = useId(), list = useRef<HTMLDivElement>(null)
  const all = useMemo(() => entries(app), [app]), found = useMemo(() => find(all, text), [all, text])
  // The groups in the order of their best entry.
  const groups = [...new Set(found.map(({ group }) => group))].map((group) => ({ group, items: found.filter((entry) => entry.group === group) }))
  const order = groups.flatMap(({ items }) => items), chosen = order[at]
  useEffect(() => {
    list.current!.querySelector("[aria-selected=true]")?.scrollIntoView({ block: "nearest" })
  }, [at, text])
  function keys(event: KeyboardEvent) {
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key]
    if (step && order.length) {
      event.preventDefault()
      setAt((at + step + order.length) % order.length)
    } else if (event.key === "Enter" && !event.nativeEvent.isComposing && chosen) {
      event.preventDefault()
      onChoose(chosen)
    }
  }
  return (
    <>
      <label className="palette-field">
        <MagnifyingGlassIcon />
        <input role="combobox" aria-expanded aria-controls={id} aria-activedescendant={chosen && id + chosen.key} aria-autocomplete="list" autoComplete="off" spellCheck={false}
          aria-label="Search" placeholder="Find a chat, an agent or an action" value={text} onKeyDown={keys} onChange={(event) => {
            setText(event.target.value)
            setAt(0)
          }} />
        <kbd>esc</kbd>
      </label>
      <div ref={list} id={id} className="palette-list" role="listbox" aria-label="Results">
        {groups.map(({ group, items }) => (
          <div key={group} role="group" aria-label={group}>
            <p className="menu-label" aria-hidden>{group}</p>
            {items.map((entry) => {
              const { key, label, hint, sign, keys } = entry, place = order.indexOf(entry)
              return (
                <div key={key} id={id + key} role="option" aria-selected={entry === chosen} className="palette-row" onPointerMove={() => setAt(place)}
                  onMouseDown={(event) => event.preventDefault()} onClick={() => onChoose(entry)}>
                  <span className="palette-sign">{sign}</span><span className="palette-name cut">{label}</span><span className="quiet small cut">{hint}</span>{keys && <kbd>{keys}</kbd>}
                </div>
              )
            })}
          </div>
        ))}
        {!order.length && <p className="quiet palette-none">Nothing found for “{text}”.</p>}
      </div>
    </>
  )
}
