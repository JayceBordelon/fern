// A new chat. It has no script of its own, so it says so.
import type { Chat } from "../../state/chat"
import { Job } from "../job"
import type { Playback } from "../playback"

const answer = (project: string) => `This preview has no model behind it, so no agent starts here. In the app, I would now read ${project}, split your job into tasks, write the checks for each of them and start the agents.

**Move the queue to Postgres** shows how that goes.`

export function fresh(playback: Playback, id: string, project: string, keep: (chat: Chat) => void) {
  const job = new Job(id, { title: "New chat", project }, playback)
  job.heard = (text) => {
    if (!job.chat.conversation.live.get().length) {
      const [title = ""] = text.split("\n")
      job.chat.head.patch({ title: title.slice(0, 60) })
      keep(job.chat)
    }
    return function* () {
      yield 600
      yield* job.say(answer(job.chat.head.get().project))
    }
  }
  return job.chat
}
