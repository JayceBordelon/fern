// The first start after the update to one session. Chats lived in the storage of the web view before. Those
// records stay as they are, because the last version still needs them if the user goes back to it.
import type { SessionBody } from "../bridge/data"
import { saved } from "./store"

const chatsKey = "fern.threads.v1", marksKey = "fern.lead.v1", routeKey = "fern.defaultRoute.v1"
// What this version has taken over, by the key it came from. Nothing is taken over twice.
const takenKey = "fern.adopted.v1"

type Fields = Record<string, unknown> | null
const rows = (key: string) => {
  const list = saved.read(key)
  return Array.isArray(list) ? (list as Fields[]) : []
}
const text = (value: unknown) => (typeof value === "string" ? value : undefined)
const numbers = (list: unknown) => (Array.isArray(list) ? list.filter((value): value is number => Number.isSafeInteger(value)) : [])
const taken = (key: string, value: string) => (saved.read(takenKey) as Fields)?.[key] === value
const take = (key: string, value: string) => saved.write(takenKey, { ...(saved.read(takenKey) as Fields), [key]: value })

// The newest chat becomes the session. It counts as taken only after the daemon has answered.
export async function adopt(request: (body: SessionBody) => Promise<unknown>) {
  const chat = rows(chatsKey).find((row) => [row?.thread, row?.run, row?.workspace].every((value) => typeof value === "string"))
  if (!chat) return
  const run = chat.run as string, mark = rows(marksKey).find((row) => row?.run === run)
  if (taken(chatsKey, run)) return
  try {
    await request({
      op: "adopt", run, thread: chat.thread as string, workspace: chat.workspace as string, driver: text(chat.driver) ?? "codex",
      model: text(chat.model), effort: text(chat.effort),
      read: { seq: Number.isSafeInteger(mark?.seq) ? (mark!.seq as number) : null, gaps: numbers(mark?.gaps), answered: numbers(mark?.answered) },
    })
  } catch (reason) {
    if ((reason as { code?: string })?.code === "offline") throw reason
    // The next start tries again, unless the session has messages by then.
    return
  }
  take(chatsKey, run)
}

// An empty session starts with the model that new chats used, if the user picked it with this catalog.
export function adoptRoute(change: (route: { model: string; effort?: string }) => void) {
  const route = saved.read(routeKey) as Fields, model = text(route?.model), effort = text(route?.effort)
  if (!route?.revised || !model) return
  const mark = JSON.stringify([model, effort])
  if (taken(routeKey, mark)) return
  take(routeKey, mark)
  change({ model, effort })
}
