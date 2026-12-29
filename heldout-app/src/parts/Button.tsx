import type { Icon } from "@phosphor-icons/react"
import { Tooltip } from "@base-ui/react/tooltip"
import type { ComponentProps, ReactElement } from "react"

// A short text for a control without one, with its keys.
function Tip({ label, keys, side = "bottom", children }: {
  label: string
  keys?: string
  side?: "top" | "bottom"
  children: ReactElement
}) {
  return (
    <Tooltip.Root>
      <Tooltip.Trigger render={children} />
      <Tooltip.Portal>
        <Tooltip.Positioner side={side} sideOffset={6} className="above">
          <Tooltip.Popup className="popup tip">{label}{keys && <kbd>{keys}</kbd>}</Tooltip.Popup>
        </Tooltip.Positioner>
      </Tooltip.Portal>
    </Tooltip.Root>
  )
}

interface Labeled extends ComponentProps<"button"> {
  label: string
  keys?: string
  icon: Icon
}

export function IconButton({ label, keys, icon: Icon, side, className = "", ...rest }: Labeled & { side?: "top" | "bottom" }) {
  return (
    <Tip label={label} keys={keys} side={side}>
      <button type="button" aria-label={label} className={"icon-button " + className} {...rest}><Icon /></button>
    </Tip>
  )
}

// A control in the bar at the top. It shows its label where there is room, and always has it for assistive technology.
export function BarButton({ label, keys, icon: Icon, ...rest }: Labeled) {
  return (
    <Tip label={label} keys={keys}>
      <button type="button" className="bar-button" {...rest}><Icon /><span>{label}</span></button>
    </Tip>
  )
}
