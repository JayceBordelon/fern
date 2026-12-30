import { CaretDownIcon } from "@phosphor-icons/react"
import { Menu } from "@base-ui/react/menu"
import { clientName, effortName } from "../lib/models"
import { product } from "../product"
import { Choices } from "../parts/Choices"
import { useStore } from "../state/use"
import { useApp } from "./app"

// The model of the Orchestrator, which chooses the models of the agents itself. Another model can take over at any time, and the
// effort can change between turns.
export function ModelMenu({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const { session } = useApp(), { models, model, effort, empty, closed, modelLocked, effortLocked, switching, driver, tools } = useStore(session.state)
  const chosen = models.find(({ id }) => id === model), name = chosen?.name ?? "Choose a model", clients = [...new Set(models.map(({ harness }) => harness))]
  const about = (client: string) => (client === "agy" ? "Approvals in its own client" : client === driver ? tools : "")
  // The first model starts with the first message, which says then what is wrong.
  const why = (id: string) => (empty || id === model ? undefined : closed[id])
  return (
    <Menu.Root modal={false} open={open} onOpenChange={(next) => {
      if (next && !empty) void session.checkModels()
      onOpenChange(next)
    }}>
      <Menu.Trigger className="pick" disabled={modelLocked} title={switching ? "Another model is taking over" : undefined} aria-label={[name, chosen && effortName(effort)].filter(Boolean).join(" ") + ", model and effort of the Orchestrator"}>{name} {chosen && <span className="quiet">{effortName(effort)}</span>}<CaretDownIcon size={12} /></Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner side="top" align="end" sideOffset={8} className="above">
          <Menu.Popup className="popup menu">
            {clients.map((client) => (
              <Choices key={client} label={[clientName(client, product), about(client)].filter(Boolean).join(" · ")} value={model} options={models.filter(({ harness }) => harness === client).map((one) => ({ value: one.id, label: one.name, closed: why(one.id) }))} onChange={(id) => void session.setModel(id)} />
            ))}
            {chosen && <>
              <Menu.Separator className="menu-line" />
              <Choices label={effortLocked ? "Effort · between turns" : "Effort"} value={effort} disabled={effortLocked} options={chosen.efforts.map((value) => ({ value, label: effortName(value) }))} onChange={(value) => void session.setEffort(value)} />
            </>}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  )
}
