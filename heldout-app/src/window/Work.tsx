import { ArrowCircleLeftIcon, CheckCircleIcon, CircleDashedIcon, DotsThreeCircleIcon, QuestionIcon, XCircleIcon } from "@phosphor-icons/react"
import { memo, useMemo, type ReactNode } from "react"
import type { Flight } from "@app/lib/flights"
import type { Readable } from "@app/state/store"
import { useStore } from "@app/state/use"
import { corner, first, grow, pick, row, step, way, type Branch, type Spot } from "../lib/tree"
import { agentWords, tally } from "../lib/words"
import { lead, type AgentRow, type Member } from "../state/agents"
import type { Chat } from "../state/chat"
import "./work.css"

interface WorkProps {
  chat: Chat
  // How many rows of agents there is room for.
  limit: number
  // The way back to the newest message, for a reader who left it.
  back: ReactNode
}

// What goes on right now: what the Orchestrator does, and the agents it waits for. Those are there to be watched, so nothing
// about them takes a click or the focus.
export function Work({ chat, limit, back }: WorkProps) {
  const { running, flights, news } = chat.agents, members = useStore(running)
  return (
    <div className="work">
      <div className="status">
        <Status chat={chat} members={members} />
        {limit < 1 && members.length > 0 && <span className="quiet cut">{tally(members.map(({ state }) => state))}</span>}
        {back}
      </div>
      {limit > 0 && members.length > 0 && <Tree members={members} limit={limit} flights={flights} />}
      <News text={news} />
    </div>
  )
}

// The Orchestrator at this moment, and for how long. The lines to its agents start here.
function Status({ chat, members }: { chat: Chat; members: readonly Member[] }) {
  const { phase, label, elapsed } = useStore(chat.conversation.status), last = useStore(chat.conversation.live).at(-1), asked = useStore(chat.questions).length > 0
  const works = members.some(({ state }) => state === "working" || state === "returned"), stopped = last?.type === "ending" && last.status === "interrupted"
  const waits = !members.length ? "" : stopped ? "Waiting for you to continue" : asked && !works ? "Waiting for your answer" : "Waiting for agents"
  return (
    <>
      {phase ? <><span className="strong">{label}</span><span className="quiet small number">{elapsed}</span></> : waits && <span className="strong">{waits}…</span>}
      {/* Every tool call changes the line above, which is too much to hear. */}
      <span role="status" className="unseen">{phase ? "Working" : waits}</span>
    </>
  )
}

const News = ({ text }: { text: Readable<string> }) => <p role="status" className="unseen">{useStore(text)}</p>

// The style sheet draws the lines, and messages move along them. Both take the lengths from one place.
const lengths = { "--row": row + "px", "--first": first + "px", "--step": step + "px", "--corner": corner + "px" }

interface TreeProps {
  members: readonly Member[]
  limit: number
  flights: Readable<readonly Flight[]>
}

// Whoever needs attention comes first, and one line counts everybody who has no row.
const Tree = memo(function Tree({ members, limit, flights }: TreeProps) {
  const { shown, rest } = useMemo(() => pick(members, limit), [members, limit]), { branches, spots } = useMemo(() => grow(lead, shown), [shown])
  const Sign = rest.every(({ state }) => state === "finished") ? CheckCircleIcon : DotsThreeCircleIcon
  return (
    <div className="agents" style={lengths}>
      <ul role="list" aria-label="Agents">
        {branches.map((branch) => <Twig key={branch.key} branch={branch} />)}
        {rest.length > 0 && <li><div className="agent" data-state="rest"><span className="agent-name"><Sign />{tally(rest.map(({ state }) => state))}</span></div></li>}
      </ul>
      <Letters spots={spots} flights={flights} />
    </div>
  )
})

// WebKit takes a list without bullets for no list, unless its role says so.
function Twig({ branch: { member: { agent }, depth, below } }: { branch: Branch<Member> }) {
  const { title, state, now, share } = useStore(agent.row)
  return (
    <li style={{ "--depth": depth }}>
      <div className="agent" data-state={state}>
        <span className="agent-name"><Sign state={state} share={share} /><span className="cut">{title}</span></span>
        <span className="agent-state">{agentWords[state]}</span>
        {(state === "working" || state === "returned") && <span className="agent-now quiet cut">{now}</span>}
      </div>
      {below.length > 0 && <ul role="list" aria-label={"Agents of " + title}>{below.map((branch) => <Twig key={branch.key} branch={branch} />)}</ul>}
    </li>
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
function Letters({ spots, flights }: { spots: ReadonlyMap<string, Spot>; flights: TreeProps["flights"] }) {
  const ways = useStore(flights).flatMap(({ id, phase, still, route }) => (route?.paths ?? []).map(({ keys }) => ({ key: [id, ...keys].join(" "), phase, still, path: way(spots, keys) })))
  return (
    <div className="letters" aria-hidden>
      {ways.map(({ key, phase, still, path }) => path && <span key={key} data-phase={phase} data-still={still || undefined} style={{ offsetPath: `path("${path}")` }} />)}
    </div>
  )
}
