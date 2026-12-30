import { useEffect, useRef, type KeyboardEvent } from "react"
import { flushSync } from "react-dom"
import { useStore } from "../state/use"
import { useApp } from "./app"

const mac = /Mac/.test(navigator.platform)

// An input method can end a word with the same key.
const composes = ({ nativeEvent: { isComposing, keyCode } }: KeyboardEvent) => isComposing || keyCode === 229

export function Composer() {
  const { session } = useApp(), { composer, images, queue } = session
  const text = useStore(composer.text), { hint, ready, sending, error, receipt, blocked, models, model, routeLocked } = useStore(session.state)
  const field = useRef<HTMLTextAreaElement>(null), picker = useRef<HTMLInputElement>(null)
  useEffect(() => {
    const node = field.current!
    composer.field = {
      focus: () => node.focus(),
      // The new text has to be in the field first.
      select(at) {
        flushSync(() => {})
        node.setSelectionRange(at, at)
      },
      selection: () => [node.selectionStart, node.selectionEnd],
    }
    session.open = (place) => {
      if (place === "attach") picker.current!.click()
    }
    node.focus()
  }, [session, composer])
  const press = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (sending || composes(event)) return
    const { key, shiftKey, metaKey, altKey, ctrlKey, repeat, currentTarget: { selectionStart: start, selectionEnd: end } } = event
    if (composer.press({ key, shiftKey, metaKey, altKey, ctrlKey, start, end })) return event.preventDefault()
    if (key !== "Enter" || shiftKey) return
    event.preventDefault()
    if (!repeat) void session.submit(session.state.get().phase === "turn" && (mac ? metaKey : ctrlKey))
  }
  return (
    <form id="composer" onSubmit={(event) => {
      event.preventDefault()
      void session.submit()
    }}>
      {error && <p role="alert">{error}</p>}
      {blocked && (
        <section role="alert">
          <p>{blocked.message}</p>
          <ul>{blocked.agents.map(({ id, title, state }) => <li key={id}>{title} · {state}</li>)}</ul>
          {blocked.offers.map(({ label, run }) => <button key={label} type="button" onClick={run}>{label}</button>)}
        </section>
      )}
      <FollowUps queue={queue} />
      <Quoted />
      <Notes />
      <Pictures />
      <Menu />
      <textarea ref={field} aria-label="Message" aria-describedby="hint" rows={3} value={text} readOnly={sending} onKeyDown={press}
        onChange={({ target }) => composer.type(target.value)} onCompositionStart={() => session.setComposing(true)} onCompositionEnd={() => session.setComposing(false)}
        onPaste={(event) => {
          const files = [...event.clipboardData.files]
          if (!files.some(({ type }) => type.startsWith("image/")) || event.clipboardData.getData("text/plain")) return
          event.preventDefault()
          images.add(files)
        }} />
      <input ref={picker} type="file" accept="image/*" multiple hidden onChange={({ target }) => {
        images.add([...target.files!])
        target.value = ""
      }} />
      <button disabled={!ready}>Send</button>{" "}
      <select aria-label="Model" value={model} disabled={routeLocked} onChange={({ target }) => void session.setModel(target.value)}>
        {!models.some(({ id }) => id === model) && <option value={model}>{model}</option>}
        {models.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
      </select>{" "}
      <small id="hint">{receipt || hint}</small>
    </form>
  )
}

function Menu() {
  const { composer } = useApp().session, { rows, cursor } = useStore(composer.menu)
  return !!rows.length && (
    <ul aria-label="Commands">
      {rows.map(({ name, title }, i) => (
        <li key={name} aria-current={i === cursor || undefined}>
          <button type="button" tabIndex={-1} onMouseDown={(event) => event.preventDefault()} onClick={() => {
            composer.point(i)
            composer.select()
          }}>/{name} · {title}</button>
        </li>
      ))}
    </ul>
  )
}

function Pictures() {
  const { images } = useApp().session, tiles = useStore(images.tiles), note = useStore(images.note)
  return (
    <>
      {!!tiles.length && <ul aria-label="Images">{tiles.map(({ key, name, url }) => (
        <li key={key}>{url && <img src={url} alt={name} height="48" />} {name} <button type="button" onClick={() => images.remove(key)}>Remove</button></li>
      ))}</ul>}
      {note && <p role="status">{note}</p>}
    </>
  )
}

function Quoted() {
  const { questions } = useApp(), { context } = useStore(questions.state)
  return context && (
    <p>{context.late ?? "Replying to " + context.row.role + " " + context.row.id}: {context.question.text} <button type="button" onClick={questions.clear}>Cancel</button></p>
  )
}

function Notes() {
  const { recall } = useApp().session, offer = useStore(recall.offer)
  return offer && (
    <details>
      <summary>{offer.summary}</summary>
      {offer.notes.map(({ id, text, checked }) => (
        <label key={id}><input type="checkbox" checked={checked} onChange={({ target }) => recall.check(id, target.checked)} /> {text}</label>
      ))}
    </details>
  )
}

function FollowUps({ queue }: { queue: ReturnType<typeof useApp>["session"]["queue"] }) {
  const { rows, title, status, canResume } = useStore(queue.state)
  return !!rows.length && (
    <section aria-label={title}>
      <p>{title} <small>{status}</small> {canResume && <button type="button" onClick={() => void queue.resume()}>Continue</button>}</p>
      <ul>
        {rows.map(({ id, text, note, draft, can }) => (
          <li key={id}>
            {draft === null ? text : <textarea aria-label="Edit the follow-up" value={draft} onChange={({ target }) => queue.write(id, target.value)} onKeyDown={(event) => {
              if (event.key !== "Escape" || composes(event)) return
              event.preventDefault()
              void queue.cancel(id)
            }} />} <small>{note}</small>
            {draft !== null && <button type="button" onClick={() => void queue.save(id)}>Save</button>}
            {can.again && <button type="button" onClick={() => void queue.again(id)}>Send again</button>}
            {can.edit && <button type="button" onClick={() => void queue.edit(id)}>Edit</button>}
            {can.remove && <button type="button" onClick={() => void queue.remove(id)}>Remove</button>}
          </li>
        ))}
      </ul>
    </section>
  )
}
