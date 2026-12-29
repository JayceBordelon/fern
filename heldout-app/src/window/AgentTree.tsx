import { ArrowCircleLeftIcon, CheckCircleIcon, CircleDashedIcon, QuestionIcon, XCircleIcon } from "@phosphor-icons/react"
import { memo, useMemo } from "react"
import type { Flight } from "@app/lib/flights"
import type { Readable } from "@app/state/store"
import { useStore } from "@app/state/use"
import { corner, first, grow, row, step, way, type Branch, type Spot } from "../lib/tree"
import { agentWords } from "../lib/words"
import { lead, type Agent, type AgentRow } from "../state/agents"
import "./agent-tree.css"

// The style sheet draws the lines, and messages move along them. Both take the lengths from one place.
const lengths = { "--row": row + "px", "--first": first + "px", "--step": step + "px", "--corner": corner + "px" }

interface Props {
  crew: readonly Agent[]
  flights: Readable<readonly Flight[]>
}

// The agents that a message of the Orchestrator started, and what became of each one. It is there to be watched, so
// nothing in it takes a click or the focus. The conversation tells its changes in words, so it is no live text itself.
export const AgentTree = memo(function AgentTree({ crew, flights }: Props) {
  const { branches, spots } = useMemo(() => grow(lead, crew), [crew])
  return (
    <div className="agents" aria-live="off" style={lengths}>
      <Branches label="Agents" branches={branches} />
      <Letters spots={spots} flights={flights} />
    </div>
  )
})

// WebKit takes a list without bullets for no list, unless its role says so.
const Branches = ({ label, branches }: { label: string; branches: readonly Branch<Agent>[] }) => (
  <ul role="list" aria-label={label}>
    {branches.map(({ key, member, depth, below }) => (
      <li key={key} style={{ "--depth": depth }}>
        <Row agent={member} />
        {below.length > 0 && <Branches label={"Agents of " + member.row.get().title} branches={below} />}
      </li>
    ))}
  </ul>
)

function Row({ agent }: { agent: Agent }) {
  const { title, state, now, share } = useStore(agent.row)
  return (
    <div className="agent" data-state={state}>
      <span className="agent-name"><Sign state={state} share={share} /><span className="cut">{title}</span></span>
      <span className="agent-state">{agentWords[state]}</span>
      {state === "working" && <span className="quiet cut">{now}</span>}
    </div>
  )
}

const signs = { queued: CircleDashedIcon, asks: QuestionIcon, returned: ArrowCircleLeftIcon, failed: XCircleIcon, finished: CheckCircleIcon }

// A ring that fills up stands for work, and an icon for everything else.
function Sign({ state, share }: Pick<AgentRow, "state" | "share">) {
  if (state === "working") return <span className="ring" style={{ "--share": share }} />
  const Icon = signs[state]
  return <Icon />
}

// The messages between the agents. Each one moves along the lines from its sender to its receiver, rests there and leaves.
function Letters({ spots, flights }: { spots: ReadonlyMap<string, Spot>; flights: Props["flights"] }) {
  const ways = useStore(flights).flatMap(({ id, phase, still, route }) => (route?.paths ?? []).map(({ keys }) => ({ id, phase, still, path: way(spots, keys) })))
  return (
    <div className="letters" aria-hidden>
      {ways.map(({ id, phase, still, path }) => path && <span key={id + path} data-phase={phase} data-still={still || undefined} style={{ offsetPath: `path("${path}")` }} />)}
    </div>
  )
}
