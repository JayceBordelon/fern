// Every scripted chat of the preview. The demo on the home page takes only the one that it plays.
import type { Address } from "../address"
import type { Start } from "../session"
import { customers } from "./customers"
import { invoices } from "./invoices"
import { limits } from "./limits"
import { nightly } from "./nightly"
import { queue } from "./queue"
import { checking, release } from "./release"
import { services } from "./services"
import { table } from "./table"

const chats = [queue, customers, limits, invoices, table, nightly, services]
// These are only there for a state of the panel, so History does not list them.
const still = [release, checking]
// The running session has got this far when the preview opens.
const opening = 16

// The chat that an address names, with the others as earlier ones.
export function starting({ chat: id, at, pause }: Omit<Address, "state">): Start {
  const chat = id === "new" ? null : [...chats, ...still].find((one) => one.id === id) ?? queue
  return { chat, earlier: chats.filter((one) => one !== chat), at: chat === queue ? at ?? opening : at, pause }
}
