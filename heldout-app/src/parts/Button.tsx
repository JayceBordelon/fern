import type { Icon } from "@phosphor-icons/react"
import { Tooltip } from "@base-ui/react/tooltip"
import type { ComponentProps, ReactElement } from "react"

interface TipProps {
  label: string
  keys: string | undefined
  side: "top" | "bottom"
  children: ReactElement
}

// A short text for a control without one, with its keys.
const Tip = ({ label, keys, side, children }: TipProps) => (
  <Tooltip.Root>
    <Tooltip.Trigger render={children} />
    <Tooltip.Portal>
      <Tooltip.Positioner side={side} sideOffset={6} className="above">
        <Tooltip.Popup className="popup tip">{label}{keys && <kbd>{keys}</kbd>}</Tooltip.Popup>
      </Tooltip.Positioner>
    </Tooltip.Portal>
  </Tooltip.Root>
)

interface Labeled extends ComponentProps<"button"> {
  label: string
  keys?: string
  icon: Icon
}

export function IconButton({ label, keys, icon: Icon, side = "bottom", className = "", ...rest }: Labeled & { side?: TipProps["side"] }) {
  return (
    <Tip label={label} keys={keys} side={side}>
      <button type="button" aria-label={label} className={"icon-button " + className} {...rest}><Icon /></button>
    </Tip>
  )
}

// A control in the bar at the top. It shows its label where there is room. Its name can say more.
// WebKit focuses a clicked button only if it has a `tabIndex`. Without one, the focus is lost when Search closes.
export function BarButton({ label, name = label, keys, icon: Icon, children, ...rest }: Labeled & { name?: string }) {
  return (
    <Tip label={name} keys={keys} side="bottom">
      <button type="button" aria-label={name} className="bar-button" tabIndex={0} {...rest}><Icon /><span className="bar-label">{label}</span> {children}</button>
    </Tip>
  )
}
