import { useMemo } from "react"
import { useStore } from "@app/state/use"
import { count } from "../lib/words"
import { Counts, FileRow } from "../parts/File"
import { useAll } from "../parts/hooks"
import { useApp } from "../state/app"
import type { Chat } from "../state/chat"

// More files than this only make the way to the review longer.
const most = 6

// What a finished job changed, below its summary.
export function Outcome({ chat }: { chat: Chat }) {
  const app = useApp(), list = useStore(chat.agents.list), stores = useMemo(() => list.map(({ files }) => files), [list])
  const files = useAll(stores).flat(), shown = files.length > most + 1 ? files.slice(0, most) : files
  if (!files.length) return null
  return (
    <section className="outcome" aria-label="Changed files">
      <header>
        <h3 className="strong">{count(files.length, "changed file")}</h3><Counts patches={files.map(({ patch }) => patch)} />
        <button type="button" className="button main" onClick={() => app.show("lead", "changes")}>Review changes</button>
      </header>
      <ul>
        {shown.map((file, i) => <li key={i}><FileRow file={file} onOpen={() => app.show("lead", "changes", file.path)} /></li>)}
        {shown.length < files.length && <li><button type="button" className="fold more" onClick={() => app.show("lead", "changes")}>Show {count(files.length - shown.length, "more file")}</button></li>}
      </ul>
    </section>
  )
}
