// A file or the output of a command. It stands beside the chat, or in its place where it needs the room.
import { ArrowsInSimpleIcon, ArrowsOutSimpleIcon } from "@phosphor-icons/react"
import { useLayoutEffect, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react"
import { saved } from "../../state/store"
import { mac } from "../../lib/keys"
import { IconButton } from "../../parts/Button"
import { Close, Frame } from "./Frame"
import { useRoom } from "./hooks"
import "./pane.css"

interface PaneProps {
  label: string
  beside: boolean
  inert: boolean
  wide: boolean
  // What stands in the bar, before the buttons that every pane has.
  bar: ReactNode
  onWiden: () => void
  onClose: () => void
  children: ReactNode
}

export function Pane({ label, beside, inert, wide, bar, onWiden, onClose, children }: PaneProps) {
  const room = useRoom()
  return (
    <Frame label={label} beside={beside} inert={inert} bar={
      <>
        {bar}
        <span className="bar-end">
          {room && <IconButton label={wide ? "Beside the chat" : "Use the whole window"} keys={mac ? "⇧⌘\\" : "Ctrl+Shift+\\"} icon={wide ? ArrowsInSimpleIcon : ArrowsOutSimpleIcon} tabIndex={0} onClick={onWiden} />}
          <Close alone={beside} onClick={onClose} />
        </span>
      </>
    }>
      {beside && <Divider />}
      {children}
    </Frame>
  )
}

// In percent of the window.
const key = "heldout.beside.v1", least = 30, most = 60, usual = 40
const known = () => {
  const share = saved.read(key)
  return typeof share === "number" && share >= least && share <= most ? share : usual
}

// The line between the chat and what stands beside it. The pointer and the arrow keys move it.
function Divider() {
  const [share, setShare] = useState(known)
  // The window makes room for it, and nothing else in the app knows how wide it is.
  useLayoutEffect(() => {
    const style = document.querySelector<HTMLElement>(".window")?.style
    style?.setProperty("--beside", `clamp(360px, ${share}%, 100% - 504px)`)
    return () => void style?.removeProperty("--beside")
  }, [share])
  function move(next: number) {
    const now = Math.min(most, Math.max(least, Math.round(next * 10) / 10))
    setShare(now)
    saved.write(key, now)
  }
  function drag(event: PointerEvent<HTMLDivElement>) {
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return
    const around = document.querySelector(".window")?.getBoundingClientRect()
    if (around) move((100 * (around.right - event.clientX)) / around.width)
  }
  function press(event: KeyboardEvent) {
    const step = { ArrowLeft: 2, ArrowRight: -2 }[event.key]
    if (!step) return
    event.preventDefault()
    move(share + step)
  }
  return (
    // A separator with a value is a control, like a slider.
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex
    <div className="divider" role="separator" aria-orientation="vertical" aria-label="Width of the pane" aria-valuenow={Math.round(share)} aria-valuemin={least} aria-valuemax={most} tabIndex={0}
      onKeyDown={press} onDoubleClick={() => move(usual)} onPointerMove={drag} onPointerDown={(event) => event.currentTarget.setPointerCapture(event.pointerId)} />
  )
}
