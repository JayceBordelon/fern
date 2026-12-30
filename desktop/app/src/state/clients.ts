// The programs that run the models: who is signed in to each one, and how much of its plan is used. `heldout status` reads both.
import type { Bridge } from "../bridge/bridge"
import type { ClientStatus, Harness } from "../bridge/data"
import { Store } from "./store"

export interface Client extends ClientStatus {
  checking: boolean
}

const unknown: Client = { signIn: null, limits: [], checking: false }

export class Clients {
  readonly state = new Store<Record<Harness, Client>>({ claude: unknown, codex: unknown, agy: unknown })

  constructor(private readonly bridge: Bridge) {}

  // What was known stays until the answer.
  readonly check = async (harness: Harness) => {
    const known = this.state.get()[harness]
    if (known.checking) return
    this.state.patch({ [harness]: { ...known, checking: true } })
    const found = await this.bridge.invoke("client_status", { harness }).catch((reason: unknown): ClientStatus => ({ signIn: { state: "failed", reason: String(reason) }, limits: [] }))
    this.state.patch({ [harness]: { ...found, checking: false } })
  }

  // Asks whoever has not said anything yet.
  readonly load = () => {
    for (const [harness, { signIn }] of Object.entries(this.state.get())) if (!signIn) void this.check(harness as Harness)
  }
}
