import type { Icon } from "@phosphor-icons/react"
import { Tooltip } from "@base-ui/react/tooltip"
import type { ComponentProps, ReactElement } from "react"

// A short text for a control without one, with its keys.
function Tip({ label, keys, side = "bottom", children }: {
  label: string
  keys?: string
  side?: "top" | "right" | "bottom" | "left"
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

interface IconButtonProps extends ComponentProps<"button"> {
  label: string
  keys?: string
  icon: Icon
  mirrored?: boolean
  side?: "top" | "right" | "bottom" | "left"
}

export function IconButton({ label, keys, icon: Icon, mirrored, side, className = "", ...rest }: IconButtonProps) {
  return (
    <Tip label={label} keys={keys} side={side}>
      <button type="button" aria-label={label} className={"icon-button " + className} {...rest}><Icon className={mirrored ? "mirrored" : undefined} /></button>
    </Tip>
  )
}
