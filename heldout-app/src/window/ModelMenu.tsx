import { CaretDownIcon } from "@phosphor-icons/react"
import { Menu } from "@base-ui/react/menu"
import { useStore } from "@app/state/use"
import type { Store } from "@app/state/store"
import { Choices } from "../parts/Choices"
import type { Choice } from "../state/chat"

const models = ["Astra 6.3", "Sol 6.2", "Opus 5.6", "Sonnet 5.6", "Neon 4"], efforts = ["Low", "Medium", "High", "Extra high"]

// The model of the Orchestrator. It chooses the models of the agents itself.
export function ModelMenu({ choice }: { choice: Store<Choice> }) {
  const { model, effort } = useStore(choice)
  return (
    <Menu.Root modal={false}>
      <Menu.Trigger className="pick" aria-label={`${model} ${effort}, model and effort of the Orchestrator`}>{model} <span className="quiet">{effort}</span><CaretDownIcon size={12} /></Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner side="top" align="end" sideOffset={8} className="above">
          <Menu.Popup className="popup menu">
            <Choices label="Model" value={model} options={models} onChange={(value) => choice.patch({ model: value })} />
            <Menu.Separator className="menu-line" />
            <Choices label="Effort" value={effort} options={efforts} onChange={(value) => choice.patch({ effort: value })} />
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  )
}
