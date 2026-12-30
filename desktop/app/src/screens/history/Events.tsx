import { useEffect, useMemo, useState } from "react"
import type { LedgerRow } from "../../bridge/data"
import { pageTimers } from "../../lib/clock"
import { clientName, modelName } from "../../lib/models"
import { useStore } from "../../state/use"
import { useApp } from "../../window/app"
import { composes } from "../../lib/keys"
import { Button } from "../../parts/Button"
import { Pick, Problem, Status, type Options } from "../parts/Rows"
import { SearchField } from "../parts/SearchField"

// Each one is what the kind of an event begins with. The search looks for it like for any other word.
const kinds: Options<string> = [["", "All kinds"], ["session.", "Sessions"], ["turn.", "Turns"], ["tool", "Tools"], ["message.", "Messages"], ["approval.", "Approvals"], ["agent_end", "Ends of agents"]]
const pause = 250
// Whatever else the store says is the reason of a failure.
const fine = /^(|Loading…|No matching events\.|Export.*|\d+ events)$/
// Without a search there is nothing to match.
const say = (status: string, query: string) => (query ? status : status.replace("No matching events.", "No events yet.")).replace(/^1 events$/, "1 event")

// The local record of what the agents did, the oldest event first.
export function Events() {
  const { ask, session: { history } } = useApp(), { rows, status, more } = useStore(history.state), [text, setText] = useState(""), [kind, setKind] = useState("")
  const query = `${kind} ${text}`.trim(), days = useMemo(() => byDay(rows), [rows]), failed = !fine.test(status)
  // It waits for a pause in the typing, but not for the first list.
  useEffect(() => pageTimers.later(query ? pause : 0, () => void history.search(query)), [history, query])
  const erase = () => ask("Delete the events of this project?", "This deletes every event of this project, also those that the search leaves out, the results of its tasks, and the tasks and messages of its earlier sessions. The agents and messages of this chat stay. So do all chats, and whatever the clients keep themselves.", "Delete events", () => history.erase())
  return (
    <>
      <p className="quiet about">What the agents did in this project in the last 30 days: tools, models and states, but no messages, commands or files. It stays on this computer.</p>
      <div className="find">
        <SearchField label="Find an event" placeholder="Kind, tool, status, model or agent" value={text} onChange={setText} onKeyDown={(event) => {
          if (event.key === "Enter" && !composes(event.nativeEvent)) void history.search(query)
        }} />
        <Pick label="Kind of event" value={kind} options={kinds} onChange={setKind} />
      </div>
      <div className="found">
        <Status text={failed ? "" : say(status, query)} />
        <span className="group-end">
          <Button className="bar-button" onClick={() => void history.export(query)}>Export</Button>
          <Button className="bar-button" onClick={erase}>Delete…</Button>
        </span>
      </div>
      {failed && <Problem text={status}><Button onClick={() => void history.search(query)}>Try again</Button></Problem>}
      {days.map(({ day, events }) => (
        <section key={day} className="day" aria-label={day}>
          <h2 className="small quiet">{day}</h2>
          <ol role="list">{events.map((row) => <Event key={row.seq} row={row} />)}</ol>
        </section>
      ))}
      {more && <Button onClick={() => void history.more()}>Load more</Button>}
    </>
  )
}

const timeOf = ({ ts_ms: sent, recv_ms: received }: LedgerRow) => new Date(sent ?? received ?? 0)

function byDay(rows: readonly LedgerRow[]) {
  const days: { day: string; events: LedgerRow[] }[] = []
  for (const row of rows) {
    const day = timeOf(row).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric" }), last = days.at(-1)
    if (last?.day === day) last.events.push(row)
    else days.push({ day, events: [row] })
  }
  return days
}

function Event({ row }: { row: LedgerRow }) {
  const { kind, tool, status, harness, model, agent_id: agent } = row
  const who = [agent === "lead" ? "Orchestrator" : agent, model && modelName(model), harness && clientName(harness, harness)].filter(Boolean).join(" · ")
  return (
    <li className="event mono">
      <time className="quiet">{timeOf(row).toLocaleTimeString("en-GB")}</time>
      <span className="event-what"><span>{kind}</span>{tool && <span>{tool}</span>}{status && <span className="state" data-state={status === "failed" ? "failed" : undefined}>{status}</span>}</span>
      <span className="event-who quiet">{who}</span>
    </li>
  )
}
