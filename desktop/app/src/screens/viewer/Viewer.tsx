import { CaretLeftIcon, CaretRightIcon, FolderOpenIcon } from "@phosphor-icons/react"
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { visibleText } from "../../lib/text"
import { LinkContext } from "../../parts/Markdown"
import type { Shown, Viewer as ViewerStore } from "../../state/viewer"
import { useStore } from "../../state/use"
import { useApp } from "../../window/app"
import { mac } from "../../lib/keys"
import { IconButton } from "../../parts/Button"
import { Guard } from "../../parts/Guard"
import { Button } from "../../parts/Button"
import { useEntrance, useNames } from "../parts/hooks"
import { Pane } from "../parts/Pane"
import { Problem, Segments, Status, Strip } from "../parts/Rows"
import { Content } from "./Content"
import { Files } from "./Files"
import { Foot } from "./Foot"
import { offers } from "./Offer"
import { find, reveal } from "./place"
import "./viewer.css"

interface ViewerProps {
  beside: boolean
  inert: boolean
  // Goes up whenever the user opened a file, and stays 0 for one that the Orchestrator shows.
  asked: number
}

// Tells the store where the reader is, and that they do something here.
function attend(viewer: ViewerStore, paper: HTMLElement) {
  const kinds = ["pointerdown", "wheel", "keydown"] as const
  for (const kind of kinds) paper.addEventListener(kind, viewer.touch, { passive: true })
  viewer.position = () => find(paper)
  return () => {
    for (const kind of kinds) paper.removeEventListener(kind, viewer.touch)
    viewer.position = () => ({})
  }
}

// The file that is open, with the way back to those before it.
export function Viewer({ beside, inert, asked }: ViewerProps) {
  const { screens, viewer } = useApp(), nameOf = useNames(), { wide, canBack, canForward, busy, shown, offer, problem } = useStore(viewer.state)
  const paper = useRef<HTMLElement>(null), preview = shown?.preview
  // While another file is on its way, what led there stays, and the focus with it.
  const [last, setLast] = useState(shown), top = shown ?? last, item = top?.item
  if (top !== last) setLast(top)
  useEntrance(paper, asked)
  useEffect(() => (paper.current ? attend(viewer, paper.current) : undefined), [viewer])
  // A file comes back where the reader left it, and a changed one stays where it is.
  useLayoutEffect(() => {
    if (paper.current && preview) reveal(paper.current, viewer.state.get().shown?.item)
  }, [viewer, preview])
  const title = top?.title ?? "", author = item?.agent && nameOf(item.agent)
  return (
    <Pane label="File" beside={beside} inert={inert} wide={wide} onWiden={viewer.widen} onClose={screens.close} bar={
      <>
        <span className="way">
          <IconButton label="Back" icon={CaretLeftIcon} aria-disabled={!canBack} tabIndex={0} onClick={() => void viewer.move(-1)} />
          <IconButton label="Forward" icon={CaretRightIcon} aria-disabled={!canForward} tabIndex={0} onClick={() => void viewer.move(1)} />
        </span>
        <h2 className="strong cut">{title}</h2>
      </>
    }>
      <div className="pane-top">
        {/* Its place is there before the file is, so nothing moves when that comes. The changes of a run have no path as long as there are none. */}
        {(!top || item?.path) && (
          <div className="pane-line">
            <p className="path mono quiet">{[item?.path && visibleText(item.path), author].filter(Boolean).join(" · ")}</p>
            {top && top.views.length > 0 && <Segments label="View" value={top.item.mode} options={top.views.map(({ mode, label }) => [mode, label] as const)} onChange={(mode) => void viewer.show(mode)} />}
            {top?.reveal && <IconButton label={mac ? "Show in Finder" : "Show in folder"} icon={FolderOpenIcon} tabIndex={0} onClick={() => void viewer.reveal(false)} />}
          </div>
        )}
        {offer && <Strip text={offers(offer)}><Button onClick={viewer.decline}>Not now</Button><Button className="button main" onClick={() => void viewer.accept()}>Show</Button></Strip>}
        {problem && <Problem text={problem} />}
        {top && top.groups.length > 0 && <Files shown={top} />}
      </div>
      <p role="status" className="unseen">{preview?.kind === "notice" ? preview.text : ""}</p>
      <section className="paper" ref={paper} tabIndex={0} aria-label={title || "File"} aria-busy={busy} data-kind={preview?.kind}>
        <div className="paper-content">
          {shown ? <Guard key={item?.path} fallback={<Problem text="This file cannot be shown here." />}><Linked shown={shown}><Content shown={shown} paper={paper} /></Linked></Guard> : <Status text={busy ? "Loading…" : ""} />}
        </div>
      </section>
      {top && <Foot shown={top} />}
    </Pane>
  )
}

// A link in a file leads from where the file is.
function Linked({ shown: { item }, children }: { shown: Shown; children: ReactNode }) {
  const { follow } = useApp(), { path = "", rooted = false, agent } = item
  return <LinkContext value={(href) => follow(href, { path, rooted, ...(agent ? { agent } : {}) })}>{children}</LinkContext>
}
