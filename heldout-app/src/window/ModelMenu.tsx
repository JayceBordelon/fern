import { CaretDownIcon, CheckIcon } from "@phosphor-icons/react"
import { Menu } from "@base-ui/react/menu"
import { useStore } from "@app/state/use"
import type { Store } from "@app/state/store"
import type { Choice } from "../state/chat"
import "./menu.css"

const models = ["Astra 6.3", "Sol 6.2", "Opus 5.6", "Sonnet 5.6", "Neon 4"], efforts = ["Low", "Medium", "High", "Extra high"]

// The model of the Orchestrator. It chooses the models of the agents itself.
export function ModelMenu({ choice }: { choice: Store<Choice> }) {
  const { model, effort } = useStore(choice)
  return (
    <Menu.Root modal={false}>
      <Menu.Trigger className="pick" aria-label={`Model of the Orchestrator: ${model}, ${effort} effort`}>{model}<span className="quiet">{effort}</span><CaretDownIcon size={12} /></Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner side="top" align="end" sideOffset={8} className="above">
          <Menu.Popup className="popup menu">
            <Group label="Model" value={model} options={models} onChange={(model) => choice.patch({ model })} />
            <Menu.Separator className="menu-line" />
            <Group label="Effort" value={effort} options={efforts} onChange={(effort) => choice.patch({ effort })} />
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  )
}

export function Group({ label, value, options, onChange }: { label: string; value: string; options: readonly string[]; onChange: (value: string) => void }) {
  return (
    <Menu.RadioGroup value={value} onValueChange={onChange} aria-label={label}>
      <Menu.Group><Menu.GroupLabel className="menu-label">{label}</Menu.GroupLabel></Menu.Group>
      {options.map((option) => (
        <Menu.RadioItem key={option} value={option} className="menu-item" closeOnClick>
          {option}<Menu.RadioItemIndicator className="menu-check"><CheckIcon /></Menu.RadioItemIndicator>
        </Menu.RadioItem>
      ))}
    </Menu.RadioGroup>
  )
}
