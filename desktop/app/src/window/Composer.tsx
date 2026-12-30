import { ArrowUpIcon, PaperclipIcon, StopIcon, XIcon } from "@phosphor-icons/react"
import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react"
import { flushSync } from "react-dom"
import { composes, mac } from "../lib/keys"
import { IconButton } from "../parts/Button"
import { useValue } from "../parts/hooks"
import { useStore } from "../state/use"
import { useApp } from "./app"
import { ModelMenu } from "./ModelMenu"
import { SavedNotes } from "./SavedNotes"
import "./composer.css"

export function Composer({ placeholder }: { placeholder?: string }) {
  const app = useApp(), { session, questions } = app, { composer, images } = session, hint = useId()
  const text = useStore(composer.text), { ready, sending, mode, hint: help } = useStore(session.state), canStop = useValue(session.conversation.status, (status) => status.canStop)
  const asks = useValue(session.approvals.asked, ({ length }) => length > 0), answers = useValue(questions.state, ({ context }) => (context && !context.late ? context.row.title : ""))
  const field = useRef<HTMLTextAreaElement>(null), picker = useRef<HTMLInputElement>(null), [choosing, setChoosing] = useState(false)
  const corrects = useValue(session.correcting, (about) => !!about)
  const says = placeholder ?? (corrects ? "Correct the message" : asks ? "Write your own answer" : answers ? "Answer " + answers : "Message the Orchestrator")
  useEffect(() => {
    const node = field.current
    if (!node) return
    const hide = composer.show({
      focus: () => node.focus(),
      // The new text has to be in the field first.
      select: (at) => {
        flushSync(() => {})
        node.setSelectionRange(at, at)
      },
      selection: () => [node.selectionStart, node.selectionEnd],
      attach: () => picker.current?.click(),
      model: () => setChoosing(true),
    })
    // A text that was not sent yet goes on at its end.
    node.setSelectionRange(node.value.length, node.value.length)
    node.focus()
    return hide
  }, [composer])
  useDrop(images.add)

  const send = () => {
    void session.submit()
    app.focusField()
  }
  const press = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (sending || composes(event.nativeEvent)) return
    const { key, shiftKey, metaKey, altKey, ctrlKey, repeat, currentTarget: { selectionStart: start, selectionEnd: end } } = event
    if (composer.press({ key, shiftKey, metaKey, altKey, ctrlKey, start, end })) return event.preventDefault()
    if (key !== "Enter" || shiftKey) return
    event.preventDefault()
    if (!repeat) void session.submit(session.state.get().phase === "turn" && (mac ? metaKey : ctrlKey))
  }
  return (
    <div className="composer">
      <SavedNotes />
      <Commands />
      <div className="field" data-command={mode === "command" || undefined}>
        <Pictures />
        <div className="field-row">
          <span className="prompt" />
          <div className="grow" data-text={text}>
            <textarea ref={field} id="message" rows={1} value={text} placeholder={says} aria-label={says} aria-describedby={hint} readOnly={sending} onKeyDown={press}
              onChange={({ target }) => composer.type(target.value)} onCompositionStart={() => session.setComposing(true)} onCompositionEnd={() => session.setComposing(false)}
              onPaste={(event) => {
                const files = [...event.clipboardData.files]
                if (!files.some(({ type }) => type.startsWith("image/")) || event.clipboardData.getData("text/plain")) return
                event.preventDefault()
                images.add(files)
              }} />
          </div>
          <IconButton label="Attach images" side="top" icon={PaperclipIcon} onClick={() => picker.current?.click()} />
          <input ref={picker} type="file" accept="image/*" multiple hidden onChange={({ target }) => {
            images.add([...(target.files ?? [])])
            target.value = ""
            app.focusField()
          }} />
          <ModelMenu open={choosing} onOpenChange={setChoosing} />
          {canStop && <IconButton label="Stop" keys="esc" side="top" icon={StopIcon} className="send" onClick={() => {
            void session.stop()
            app.focusField()
          }} />}
          {(!canStop || ready) && <IconButton label="Send" keys="↩" side="top" icon={ArrowUpIcon} className="send" data-ready={ready || undefined} aria-disabled={!ready} onClick={send} />}
        </div>
      </div>
      <p id={hint} className="hint small quiet">{help}</p>
    </div>
  )
}

// Files can be dropped anywhere in the window. Without this, the web view would open them instead.
function useDrop(add: (files: Iterable<File>) => void) {
  useEffect(() => {
    const gone = new AbortController(), { signal } = gone
    document.addEventListener("dragover", (event) => event.preventDefault(), { signal })
    document.addEventListener("drop", (event) => {
      event.preventDefault()
      if (event.dataTransfer?.files.length) add([...event.dataTransfer.files])
    }, { signal })
    return () => gone.abort()
  }, [add])
}

// The images that go out with the message, and why one is missing.
function Pictures() {
  const app = useApp(), { images } = app.session, tiles = useStore(images.tiles), note = useStore(images.note)
  return (
    <>
      {tiles.length > 0 && (
        <ul role="list" className="files" aria-label="Images">
          {tiles.map(({ key, name, url }) => (
            <li key={key} className="small">{url && <img src={url} alt="" />}<span className="cut">{name}</span>{!url && <span className="quiet">Loading</span>}
              <button type="button" aria-label={"Remove " + name} onClick={() => {
                images.remove(key)
                app.focusField()
              }}><XIcon size={12} /></button>
            </li>
          ))}
        </ul>
      )}
      <p role="status" className="files-note small quiet">{note}</p>
    </>
  )
}

// What a "/" at the start offers. The focus stays in the message field, whose keys move through the list.
function Commands() {
  const { composer } = useApp().session, { rows, cursor } = useStore(composer.menu)
  return rows.length > 0 && (
    <div className="popup menu commands" role="listbox" aria-label="Commands">
      {rows.map(({ name, title }, i) => (
        <button key={name} type="button" role="option" aria-selected={i === cursor} tabIndex={-1} className="menu-item" data-highlighted={i === cursor || undefined} onMouseDown={(event) => event.preventDefault()} onClick={() => {
          composer.point(i)
          composer.select()
        }}><span className="mono">/{name}</span><span className="quiet">{title}</span></button>
      ))}
    </div>
  )
}
