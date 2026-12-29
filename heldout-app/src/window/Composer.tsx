import { ArrowUpIcon, PaperclipIcon, StopIcon, XIcon } from "@phosphor-icons/react"
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react"
import { useStore } from "@app/state/use"
import { IconButton } from "../parts/Button"
import { useLength } from "../parts/hooks"
import { useApp } from "../state/app"
import type { Chat } from "../state/chat"
import { ModelMenu } from "./ModelMenu"
import "./composer.css"

export function Composer({ chat, onSend, placeholder }: { chat: Chat; onSend: () => void; placeholder: string }) {
  const app = useApp(), text = useStore(chat.draft), { canStop } = useStore(chat.conversation.status)
  const field = useRef<HTMLTextAreaElement>(null), picker = useRef<HTMLInputElement>(null), [files, setFiles] = useState<readonly string[]>([]), width = useLength(field, "clientWidth")
  useEffect(() => {
    app.focusField = () => field.current?.focus()
    app.focusField()
  }, [app, chat])
  // One line at rest, and as many as the text needs at this width.
  useLayoutEffect(() => {
    const node = field.current!
    node.style.height = "0"
    node.style.height = Math.min(node.scrollHeight, 200) + "px"
  }, [text, width])

  function send() {
    const message = [text.trim(), files.length && "Attached: " + files.join(", ")].filter(Boolean).join("\n\n")
    if (!message) return
    chat.draft.set("")
    setFiles([])
    chat.send(message)
    onSend()
  }
  const keys = (event: KeyboardEvent) => {
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return
    event.preventDefault()
    send()
  }
  const empty = !text.trim() && !files.length
  return (
    <div className="field">
      {files.length > 0 && (
        <ul className="files">
          {files.map((file) => (
            <li key={file} className="small"><span className="cut">{file}</span>
              <button type="button" aria-label={"Remove " + file} onClick={() => setFiles(files.filter((known) => known !== file))}><XIcon size={12} /></button>
            </li>
          ))}
        </ul>
      )}
      <div className="field-row">
        <IconButton label="Attach files" side="top" icon={PaperclipIcon} onClick={() => picker.current!.click()} />
        <input ref={picker} type="file" multiple hidden onChange={({ target }) => {
          setFiles([...new Set([...files, ...[...(target.files ?? [])].map(({ name }) => name)])])
          target.value = ""
        }} />
        <textarea ref={field} rows={1} value={text} placeholder={placeholder} aria-label={placeholder} onChange={(event) => chat.draft.set(event.target.value)} onKeyDown={keys} />
        <ModelMenu choice={chat.choice} />
        {canStop && <IconButton label="Stop" keys="esc" side="top" icon={StopIcon} className="send" onClick={chat.react.stop} />}
        {(!canStop || !empty) && <IconButton label="Send" keys="↩" side="top" icon={ArrowUpIcon} className="send" data-ready={!empty || undefined} aria-disabled={empty} onClick={send} />}
      </div>
    </div>
  )
}
