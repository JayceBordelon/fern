import { ArrowDownIcon, ArrowUpIcon, CaretLeftIcon } from "@phosphor-icons/react"
import { Fragment, memo, useEffect, useLayoutEffect, useRef } from "react"
import type { Flight } from "../lib/flights"
import type { Readable } from "../state/store"
import { useStore } from "../state/use"
import { awaited, cell, grow, line, waits, way, type Branch, type Spot, type Wait } from "../lib/tree"
import { agentWords, count, stuck, tally } from "../lib/words"
import { useLines, useValue } from "../parts/hooks"
import { Printed, Sign } from "../parts/Sign"
import { lead, type Member } from "../state/agents"
import { useApp } from "./app"
import "./agents.css"

// Whoever works on the job right now or needs the user, beside the chat, as a terminal prints it. They are there to be watched, so
// none of them takes a click or the focus. Only the panel does, while there is more in it than it shows.
export const Agents = memo(function Agents() {
  const app = useApp(), { agents } = app, members = useStore(agents.running), panel = useRef<HTMLElement>(null), [first, end] = useLines(panel, line)
  const model = useValue(agents.outline, (outline) => outline?.nodes.get(lead)?.runs ?? "")
  const { branches, checks, spots, lines } = grow(lead, members), waiting = waits(members, spots), room = Math.max(0, ...waiting.map(({ place }) => place + 1))
  // The Orchestrator has the first line, and after the last one there is an empty one.
  const scrolls = lines + 2 > end - first, at = ({ key }: Member) => (spots.get(key)?.above ?? 0) + 1
  // Whoever scrolls it with the keys goes on in the message field once there is no more to scroll, or no panel. Without a
  // `tabIndex`, the browser would drop the focus before that.
  useLayoutEffect(() => {
    const node = panel.current, leave = () => {
      if (document.activeElement === node) app.focusField()
    }
    if (!scrolls) leave()
    return leave
  }, [app, scrolls])
  return (
    <aside className="agents" aria-label="Agents" ref={panel} tabIndex={scrolls ? 0 : -1}>
      {first > 0 && <More side="above" members={members.filter((member) => at(member) <= first)} />}
      <div className="agents-tree" style={{ "--room": room }}>
        <p className="agents-lead"><span className="strong">Orchestrator</span>{model && <><span className="unseen">, </span><span className="quiet">{model}</span></>}</p>
        <ul role="list" className="branches" aria-label="Agents">
          {branches.map((branch) => <Twig key={branch.key} branch={branch} members={members} />)}
          {checks.length > 0 && <li><span className="unseen">{checks.length} to check: {checks.map(({ title }) => title).join(", ")}</span><span className="quiet" aria-hidden>{checks.length} to check</span></li>}
        </ul>
        <svg className="agents-waits" aria-hidden>{waiting.map((wait) => <Waits key={wait.key} wait={wait} room={room} />)}</svg>
        <Letters spots={spots} flights={agents.flights} />
      </div>
      {end <= lines && <More side="below" members={members.filter((member) => at(member) >= end - 2)} />}
    </aside>
  )
})

// The title has the first line, because that is what the user looks for. A screen reader gets one sentence for each agent, as a
// single text, and nothing of the drawing.
function Twig({ branch: { member, lines, below }, members }: { branch: Branch<Member>; members: readonly Member[] }) {
  const { title, model, state, now, share } = member, node = useRef<HTMLDivElement>(null), after = awaited(member, members)
  const does = now && ", " + now, needs = after.length ? ", waits for " + after.map((other) => other.title).join(", ") : ""
  useEffect(() => {
    if (stuck(state)) node.current?.scrollIntoView({ block: "nearest" })
  }, [state])
  return (
    <li>
      <span className="unseen">{`${title}${model && ", " + model}: ${agentWords[state]}${does}${needs}`}</span>
      <div className="agent" data-state={state} style={{ "--lines": lines }} ref={node} aria-hidden>
        <Sign state={state} share={share} /><span className="agent-name cut">{title}</span>{state !== "working" && <span className="state" data-state={state}>{agentWords[state].toLowerCase()}</span>}
        {(model || now) && <span className="agent-does"><span className="agent-model">{model}{model && now && " · "}</span>{now && <Printed text={now} />}</span>}
      </div>
      {below.length > 0 && <ul role="list" className="branches" aria-label={"Agents of " + title}>{below.map((branch) => <Twig key={branch.key} branch={branch} members={members} />)}</ul>}
    </li>
  )
}

// To the right of the agents, where 0 is the end of their lines. Where it crosses another connector, that one has a gap.
function Waits({ wait: { from, to, place }, room }: { wait: Wait; room: number }) {
  const x = -(place + 0.5) * cell, start = -room * cell - 4, ends = [...from, ...to]
  const path = `M${x} ${Math.min(...ends)}V${Math.max(...ends)}` + ends.map((y) => `M${start} ${y}H${x}`).join("")
  return <><path className="gap" d={path} /><path d={path} />{to.map((y) => <CaretLeftIcon key={y} className="arrow" x={start - 8} y={y - 6} size={12} weight="fill" />)}</>
}

// The messages between the agents. Each one moves along the connectors from its sender to its receiver, rests there and leaves. It
// does not start anew if its sender leaves the panel meanwhile.
function Letters({ spots, flights }: { spots: ReadonlyMap<string, Spot>; flights: Readable<readonly Flight[]> }) {
  const ways = useStore(flights).flatMap(({ id, phase, still, route }) => (route?.paths ?? []).map(({ keys }) => ({ key: id + " " + keys.at(-1), phase, still, path: way(spots, keys) })))
  return (
    <div className="letters" aria-hidden>
      {ways.map(({ key, phase, still, path }) => path && <span key={key} data-phase={phase} data-still={still || undefined} style={{ offsetPath: `path("${path}")` }} />)}
    </div>
  )
}

// Those who are out of sight, at that end of the panel. All of them stand in the list, so this is only to be seen.
const More = ({ side, members }: { side: "above" | "below"; members: readonly Member[] }) => members.length > 0 && (
  <p className="more" data-side={side} aria-hidden>
    {side === "above" ? <ArrowUpIcon size={12} weight="bold" /> : <ArrowDownIcon size={12} weight="bold" />}<Sums members={members} />
  </p>
)

// All of them in one line, for a window without room for the panel.
export const Tally = () => <p className="tally mono"><Sums members={useStore(useApp().agents.running)} noun /></p>

// How many agents are in each state. Those who are stuck come first and have a name. Where the room ends, the others go first.
function Sums({ members, noun = false }: { members: readonly Member[]; noun?: boolean }) {
  const sums = tally(members), named = sums.filter(({ names }) => names.length > 0), others = sums.filter(({ names }) => !names.length)
  const number = (n: number, first: boolean) => (noun && first ? count(n, "agent") : n) + " "
  return (
    <>
      {named.map(({ state, n, words, names }, i) => (
        <span key={state} className="stuck">
          {n === 1 && <span className="cut">{names}</span>}
          <span className="state" data-state={state}>{n > 1 && number(n, !i)}{words}</span>
          {n > 1 && <span className="cut">{names.join(", ")}</span>}
        </span>
      ))}
      <span className="cut">{others.map(({ state, n, words }, i) => (
        <Fragment key={state}>{i > 0 && ", "}<span className="state" data-state={state}>{number(n, !i && !named.length)}{words}</span></Fragment>
      ))}</span>
    </>
  )
}
