import { ArrowUpIcon, PaperclipIcon, StopIcon, XIcon } from "@phosphor-icons/react"
import { useEffect, useRef, type KeyboardEvent } from "react"
import { useStore } from "@app/state/use"
import { composes } from "../lib/keys"
import { IconButton } from "../parts/Button"
import { useValue } from "../parts/hooks"
import { useApp } from "../state/app"
import type { Chat } from "../state/chat"
import { ModelMenu } from "./ModelMenu"
import "./composer.css"

export function Composer({ chat, onSend, placeholder }: { chat: Chat; onSend: () => void; placeholder: string }) {
  const app = useApp(), { text, files } = useStore(chat.draft), canStop = useValue(chat.conversation.status, (status) => status.canStop)
  const picker = useRef<HTMLInputElement>(null), empty = !text.trim() && !files.length
  // A text that was not sent yet goes on at its end.
  useEffect(() => {
    const field = app.field.current, end = field?.value.length ?? 0
    field?.setSelectionRange(end, end)
    app.focusField()
  }, [app])

  function send() {
    if (empty) return
    chat.draft.set({ text: "", files: [] })
    chat.send([text.trim(), files.length && "Attached: " + files.join(", ")].filter(Boolean).join("\n\n"))
    onSend()
    app.focusField()
  }
  const press = (event: KeyboardEvent) => {
    if (event.key !== "Enter" || event.shiftKey || composes(event.nativeEvent)) return
    event.preventDefault()
    send()
  }
  return (
    <div className="field">
      {files.length > 0 && (
        <ul role="list" className="files">
          {files.map((file) => (
            <li key={file} className="small"><span className="cut">{file}</span>
              <button type="button" aria-label={"Remove " + file} onClick={() => {
                chat.draft.patch({ files: files.filter((other) => other !== file) })
                app.focusField()
              }}><XIcon size={12} /></button>
            </li>
          ))}
        </ul>
      )}
      <div className="field-row">
        <span className="prompt" />
        <div className="grow" data-text={text}>
          <textarea ref={app.field} rows={1} value={text} placeholder={placeholder} aria-label={placeholder} onChange={(event) => chat.draft.patch({ text: event.target.value })} onKeyDown={press} />
        </div>
        <IconButton label="Attach files" side="top" icon={PaperclipIcon} onClick={() => picker.current?.click()} />
        <input ref={picker} type="file" multiple hidden onChange={({ target }) => {
          chat.draft.patch({ files: [...new Set([...files, ...[...(target.files ?? [])].map(({ name }) => name)])] })
          target.value = ""
        }} />
        <ModelMenu choice={chat.choice} />
        {canStop && <IconButton label="Stop" keys="esc" side="top" icon={StopIcon} className="send" onClick={() => {
          chat.react.stop()
          app.focusField()
        }} />}
        {(!canStop || !empty) && <IconButton label="Send" keys="↩" side="top" icon={ArrowUpIcon} className="send" data-ready={!empty || undefined} aria-disabled={empty} onClick={send} />}
      </div>
    </div>
  )
}
