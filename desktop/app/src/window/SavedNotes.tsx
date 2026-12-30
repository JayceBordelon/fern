import { CaretRightIcon } from "@phosphor-icons/react"
import { useState } from "react"
import { useStore } from "../state/use"
import { useApp } from "./app"

// Saved notes that fit what the user writes. Only checked ones go out with the message.
export function SavedNotes() {
  const { recall } = useApp().session, offer = useStore(recall.offer), [open, setOpen] = useState(false)
  return offer && (
    <section className="tools saved" aria-label="Saved notes">
      <button type="button" className="fold" aria-expanded={open} onClick={() => setOpen(!open)}>{offer.summary}<CaretRightIcon size={12} className="caret" /></button>
      {open && <>
        <p className="quiet">Only checked notes go to {offer.recipient} with this message.</p>
        <ul role="list">{offer.notes.map(({ id, text, checked, about }) => (
          <li key={id}><label><input type="checkbox" checked={checked} onChange={({ target }) => recall.check(id, target.checked)} /><span>{text} <span className="quiet">{about}</span></span></label></li>
        ))}</ul>
      </>}
    </section>
  )
}
