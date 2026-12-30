// The only module that knows Tauri. The preview and the website leave it out, with its package.
import { invoke } from "@tauri-apps/api/core"
import { listen } from "@tauri-apps/api/event"
import { failure, type Bridge } from "./bridge"

export const tauri: Bridge = {
  invoke: (name, ...args) =>
    invoke<never>(name, args[0]).catch((reason) => {
      throw failure(reason)
    }),
  listen: (name, handle) => listen<never>(name, ({ payload }) => handle(payload)),
}
