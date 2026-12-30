// The screens that open over the chat, such as Settings. Each one has an entry in Search, and its keys work everywhere.
import type { Icon } from "@phosphor-icons/react"
import { Store } from "../state/store"

export interface Screen {
  name: string
  label: string
  icon: Icon
  // The key that opens it together with Cmd or Ctrl.
  key?: string
}

// Whatever stands here can be opened. A name that does not is ignored.
export const list: readonly Screen[] = []

export interface Opened {
  name: string
  // What it shows first.
  options: Readonly<Record<string, string>>
}

class Screens extends Store<Opened | null> {
  readonly open = (name: string, options: Opened["options"] = {}) => {
    if (list.some((screen) => screen.name === name)) this.set({ name, options })
  }

  readonly close = () => this.set(null)
}

export const screens = new Screens(null)
