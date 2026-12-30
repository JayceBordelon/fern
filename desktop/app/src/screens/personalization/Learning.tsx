// What Heldout may keep from the work. Settings and Personalization both show these switches.
import type { ReactNode } from "react"
import { useStore } from "../../state/use"
import { useApp } from "../../window/app"
import { product } from "../../product"
import { Group, Switch } from "../parts/Rows"

export function Learning({ end }: { end?: ReactNode }) {
  const { ask, session: { memory }, settings } = useApp(), { list, status } = useStore(memory.state), results = useStore(settings.results)
  function keep(on: boolean) {
    if (on) void settings.setResults(true)
    else ask("Delete the results of all tasks?", `${product} deletes what it kept in every project and keeps nothing for new tasks. Tasks, chats and notes stay.`, "Delete results", () => settings.setResults(false))
  }
  return (
    <Group title="Learning" end={end}>
      <Switch label="Recall notes" note="Up to three that fit show up while you write, and you check which to send. The first message of a chat can take some along by itself, and models can search them."
        value={list?.recall ?? null} problem={!list && status.bad ? status.text : ""} onChange={(recall) => void memory.set({ recall })} />
      <Switch label="Let the Orchestrator save notes" note="What later chats need. The chat says so each time, and the list names the author." value={list?.saves ?? null} onChange={(saves) => void memory.set({ saves })} />
      <Switch label="Learn from my corrections" note="What you say on two days can become a suggestion. This keeps up to 200 of your sentences per project. Turning it off stops that, and Reset deletes them."
        value={list?.learning ?? null} onChange={(learning) => void memory.set({ learning })} />
      <Switch label="Keep results of tasks" note="Prompt, model, cost and outcome, for 180 days on this computer. They show the Orchestrator what worked in the project. Turning it off deletes them."
        {...results} onChange={keep} />
    </Group>
  )
}
