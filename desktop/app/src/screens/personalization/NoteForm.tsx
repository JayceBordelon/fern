import { useId } from "react"
import { places } from "../../state/memory"
import { useStore } from "../../state/use"
import { useApp } from "../../window/app"
import { composes } from "../../lib/keys"
import { Button } from "../../parts/Button"
import { useOpening } from "../parts/hooks"
import { Segments, Switch, type Options } from "../parts/Rows"

const longest = 900
const options: Options<"workspace" | "everywhere"> = [["workspace", places.workspace], ["everywhere", places.everywhere]]

// Writes a new note, or changes the one that stands in its place.
export function NoteForm({ onEnd }: { onEnd: () => void }) {
  const { memory } = useApp().session, { draft } = useStore(memory.state), { id, text, scope, always } = draft
  const field = useOpening(), name = useId()
  function end() {
    memory.discard()
    onEnd()
  }
  // The store empties the draft once the note is saved. After a refusal or a conflict it is still there.
  async function save() {
    if (!text.trim()) return
    await memory.save()
    if (!memory.state.get().draft.text) onEnd()
  }
  return (
    // The keys come from the fields in it.
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <form className="note-form" onSubmit={(event) => {
      event.preventDefault()
      void save()
    }} onKeyDown={(event) => {
      if (event.defaultPrevented || composes(event.nativeEvent)) return
      if (event.key === "Escape") {
        event.preventDefault()
        end()
      } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault()
        void save()
      }
    }}>
      <label className="unseen" htmlFor={name}>{id ? "Edit the note" : "New note"}</label>
      <div className="field"><div className="grow note-text" data-text={text}>
        <textarea id={name} ref={field} rows={1} maxLength={longest} value={text} placeholder="Use pnpm instead of npm." onChange={(event) => memory.write({ text: event.target.value })} />
      </div></div>
      <div className="note-where"><Segments label="Where it holds" value={scope} options={options} onChange={(value) => memory.write({ scope: value })} /></div>
      <Switch label="Offer it with any message" note="Even if no word matches. Up to three notes go with a message." value={always} onChange={(value) => memory.write({ always: value })} />
      <div className="note-end">
        <Button onClick={end}>Cancel</Button>
        <Button type="submit" className="button main" aria-disabled={!text.trim()}>{id ? "Save" : "Save note"}</Button>
      </div>
    </form>
  )
}
