import { useState, type KeyboardEvent, type PointerEvent } from "react"
import { panelLimits, useApp } from "../state/app"

// The left edge of the panel. Drag it, or move it with the arrow keys. A double click goes back to the usual width.
export function Divider({ size }: { size: number }) {
  const { panelWidth } = useApp(), [grip, setGrip] = useState<number | null>(null)
  const drag = ({ clientX }: PointerEvent) => grip !== null && panelWidth.set(grip - clientX)
  const nudge = (event: KeyboardEvent) => {
    const way = { ArrowLeft: 1, ArrowRight: -1 }[event.key]
    if (!way) return
    event.preventDefault()
    panelWidth.set(size + way * (event.shiftKey ? 80 : 16))
  }
  return (
    <div className="divider" role="separator" tabIndex={0} aria-orientation="vertical" aria-label="Width of the panel"
      aria-valuenow={size} aria-valuemin={panelLimits.least} aria-valuemax={panelLimits.most}
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId)
        setGrip(event.clientX + size)
      }}
      onPointerMove={drag} onLostPointerCapture={() => setGrip(null)} onDoubleClick={() => panelWidth.set(null)} onKeyDown={nudge} />
  )
}
