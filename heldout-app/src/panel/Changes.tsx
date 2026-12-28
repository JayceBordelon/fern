import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react"
import { colorDiff, parseDiff } from "@app/lib/diff"
import { Diff } from "@app/parts/Code"
import { useStore } from "@app/state/use"
import { arrows } from "../lib/keys"
import { Counts, FileRow, split } from "../parts/File"
import { useAll } from "../parts/hooks"
import type { Agent, FileChange } from "../state/agents"
import type { Chat, View } from "../state/chat"

const keyOf = (agent: Agent, file: FileChange) => agent.key + ":" + file.path

// The files that an agent changed, and below them every change. For the Orchestrator, the files of all agents.
export function Changes({ chat, agent, view }: { chat: Chat; agent: Agent; view: View }) {
  const list = useStore(chat.agents.list), lead = agent === chat.agents.lead
  const agents = useMemo(() => (lead ? list.slice(1) : [agent]), [lead, list, agent]), stores = useMemo(() => agents.map(({ files }) => files), [agents])
  const changed = useAll(stores), groups = agents.map((agent, i) => ({ agent, files: changed[i]! })).filter(({ files }) => files.length)
  const all = groups.flatMap(({ agent, files }) => files.map((file) => ({ agent, file, key: keyOf(agent, file) })))
  const pane = useRef<HTMLDivElement>(null), { current, open } = useSpy(pane), chosen = all.some(({ key }) => key === current) ? current : all[0]?.key
  // A link can name the file.
  useLayoutEffect(() => {
    const named = view.file && all.find(({ file }) => file.path === view.file)
    if (named) open(named.key)
  }, [view, open])
  return (
    <>
      {all.length > 1 && (
        <nav className="files-list" aria-label="Files" onKeyDown={(event) => arrows(event, "button")}>
          {groups.map(({ agent, files }) => (
            <section key={agent.key}>
              {lead && <Name agent={agent} />}
              <ul>{files.map((file) => {
                const key = keyOf(agent, file)
                return <li key={key}><FileRow file={file} current={key === chosen} stop={key === chosen} onOpen={() => open(key)} /></li>
              })}</ul>
            </section>
          ))}
        </nav>
      )}
      <div ref={pane} className="panel-scroll diffs" tabIndex={0} role="region" aria-label="Changes">
        {!all.length && <p className="quiet empty">No changes yet. Each file appears here while it is written.</p>}
        {all.map(({ key, agent, file }) => <Change key={key} id={key} chat={chat} file={file} by={lead ? agent : null} />)}
      </div>
    </>
  )
}

const Name = ({ agent }: { agent: Agent }) => <h3 className="small strong quiet">{useStore(agent.row).title}</h3>

const Change = memo(function Change({ id, chat, file, by }: { id: string; chat: Chat; file: FileChange; by: Agent | null }) {
  const { folder, name } = split(file.path), { hunks } = useMemo(() => colorDiff(file.path, parseDiff(file.patch)), [file])
  return (
    <section data-file={id} data-kind={file.kind}>
      <h3 className="file-head">
        <span className="file-path mono"><span className="quiet cut">{folder && folder + "/"}</span><b>{name}</b></span>
        {file.kind !== "M" && <span className="small quiet">{file.kind === "A" ? "New file" : "Deleted"}</span>}
        {by && <button type="button" className="link small quiet" onClick={() => chat.show({ agent: by.key, tab: "changes", file: file.path }, true)}><Title agent={by} /></button>}
        <Counts patches={[file.patch]} />
      </h3>
      <Diff hunks={hunks} fresh={-1} />
    </section>
  )
})

const Title = ({ agent }: { agent: Agent }) => useStore(agent.row).title

// Which file the reader looks at. A chosen one stays chosen, also when the end of the list keeps it from the top.
function useSpy(pane: RefObject<HTMLElement | null>) {
  const [current, setCurrent] = useState(""), placed = useRef(-1)
  useEffect(() => {
    const node = pane.current!
    const look = () => {
      if (node.scrollTop === placed.current) return
      placed.current = -1
      const at = [...node.querySelectorAll<HTMLElement>("[data-file]")].findLast(({ offsetTop }) => offsetTop <= node.scrollTop + 12)
      if (at) setCurrent(at.dataset.file!)
    }
    node.addEventListener("scroll", look, { passive: true })
    return () => node.removeEventListener("scroll", look)
  }, [pane])
  const open = useCallback((key: string) => {
    const node = pane.current!
    node.scrollTop = node.querySelector<HTMLElement>(`[data-file="${CSS.escape(key)}"]`)!.offsetTop
    placed.current = node.scrollTop
    setCurrent(key)
  }, [pane])
  return { current, open }
}
