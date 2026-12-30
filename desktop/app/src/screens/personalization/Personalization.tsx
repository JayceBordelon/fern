import { CaretRightIcon, FolderOpenIcon, PlusIcon } from "@phosphor-icons/react"
import { useEffect, useRef, useState } from "react"
import type { Note, Suggestion } from "../../bridge/data"
import { useStore } from "../../state/use"
import { useApp } from "../../window/app"
import { Button } from "../../parts/Button"
import { useAttempt } from "../parts/hooks"
import { Group, Problem, Row, Status } from "../parts/Rows"
import { Learning } from "./Learning"
import { NoteForm } from "./NoteForm"
import { NoteRow, Quotes } from "./NoteRow"
import { aboutSuggestion, against } from "./words"
import "./personalization.css"

// The notes that Heldout brings back, what it suggests to note, and what it may keep.
export function Personalization() {
  const { session, settings } = useApp(), { memory } = session, { list, status } = useStore(memory.state)
  useEffect(() => {
    session.openPersonalization()
    void settings.setResults()
  }, [session, settings])
  const news = <div className="latest"><Status text={status.bad ? "" : status.text} />{status.bad && <Problem text={status.text}>{!list && <Button onClick={() => void memory.refresh()}>Try again</Button>}</Problem>}</div>
  if (!list) return news
  const { items = [], suggestions = [], unreadable = [] } = list, ready = suggestions.filter((suggestion) => suggestion.ready), heard = suggestions.filter((suggestion) => !suggestion.ready)
  return (
    <>
      {news}
      {ready.length > 0 && (
        <Group title="Suggestions" note="From your corrections. Nothing uses them until you save them.">
          <ul role="list">{ready.map((suggestion) => (
            <Said key={suggestion.id} said={suggestion}>
              <Button aria-label={"Never suggest: " + suggestion.text} onClick={() => void memory.never(suggestion)}>Never suggest</Button>
              <Button aria-label={"Save as note: " + suggestion.text} onClick={() => void memory.confirm(suggestion)}>Save as note</Button>
            </Said>
          ))}</ul>
        </Group>
      )}
      <Notes items={items} />
      {/* Sentences that were said once, or taken back. They wait here until they are said again. */}
      {heard.length > 0 && (
        <details className="group">
          <summary className="group-top"><h2>Heard, but not suggested</h2><span className="quiet number">{heard.length}</span><CaretRightIcon size={12} className="caret quiet" /></summary>
          <ul role="list">{heard.map((suggestion) => (
            <Said key={suggestion.id} said={suggestion}>
              <Button aria-label={"Never suggest: " + suggestion.text} onClick={() => void memory.never(suggestion)}>Never suggest</Button>
              <Button aria-label={"Forget: " + suggestion.text} onClick={() => void memory.forget(suggestion)}>Forget</Button>
            </Said>
          ))}</ul>
        </details>
      )}
      {unreadable.length > 0 && (
        <Group title="Files that are not used" note="They stay as they are, and no model gets them.">
          <ul role="list">{unreadable.map(({ file, reason }) => <li key={file}><Row label={<code>{file}</code>} note={reason} /></li>)}</ul>
        </Group>
      )}
      <Learning />
      <Use />
    </>
  )
}

const Said = ({ said, children }: { said: Suggestion; children: React.ReactNode }) => (
  <li><Row label={said.text} note={<>{aboutSuggestion(said)}{against(said)}<Quotes note={said} /></>}>{children}</Row></li>
)

function Notes({ items }: { items: readonly Note[] }) {
  const { memory } = useApp().session, { draft } = useStore(memory.state), [adding, setAdding] = useState(false), fresh = adding && !draft.id, add = useRef<HTMLButtonElement>(null)
  function end() {
    add.current?.focus()
    setAdding(false)
  }
  // Whoever takes the text that a note has by now starts over in another form.
  return (
    <Group title="Notes" note="Each one is a file that all models share and that you can also edit yourself." end={
      <>
        <OpenFolder />
        <Button className="bar-button" ref={add} onClick={() => {
          if (draft.id) memory.discard()
          setAdding(true)
        }}><PlusIcon />New note</Button>
      </>
    }>
      {fresh && <NoteForm onEnd={end} />}
      {items.length > 0 && <ul role="list">{items.map((note) => <li key={note.id}>{note.id === draft.id ? <NoteForm key={draft.version} onEnd={() => {}} /> : <NoteRow note={note} />}</li>)}</ul>}
      {!items.length && !fresh && <p className="quiet none">No notes yet. Write down what holds for every job, such as “Use pnpm instead of npm.”</p>}
    </Group>
  )
}

function OpenFolder() {
  const { openNotes } = useApp(), [problem, attempt] = useAttempt()
  return (
    <>
      {problem && <Problem text={problem} />}
      <Button className="bar-button" onClick={() => attempt(openNotes)}><FolderOpenIcon />Open the folder</Button>
    </>
  )
}

function Use() {
  const { memory, recall } = useApp().session, [title, ...lines] = useStore(recall.usage)
  return (
    <Group title="Use">
      {title && <Row label={title} note={lines.length > 0 && lines.map((line) => <span key={line} className="quote">{line}</span>)} />}
      <Row label="Start over" note="Deletes past corrections, or also the notes of this project or of all projects.">
        <Button onClick={memory.reset}>Reset…</Button>
      </Row>
    </Group>
  )
}
