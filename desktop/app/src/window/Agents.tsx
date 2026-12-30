import { ArrowDownIcon, ArrowUpIcon, CaretLeftIcon } from "@phosphor-icons/react"
import { Fragment, memo, useEffect, useLayoutEffect, useRef, type AnimationEvent, type ReactNode } from "react"
import type { Flight } from "../lib/flights"
import type { Readable } from "../state/store"
import { useStore } from "../state/use"
import { awaited, cell, grow, line, waits, way, type Branch, type Spot, type Wait } from "../lib/tree"
import { agentWords, count, lasting, stuck, tally } from "../lib/words"
import { useLines, useValue } from "../parts/hooks"
import { Printed, Sign } from "../parts/Sign"
import { lead, type Member } from "../state/agents"
import { useApp } from "./app"
import "./agents.css"

// All who work move in the same step, however late one of them starts, as a terminal draws its lines.
function keepStep({ animationName, currentTarget }: AnimationEvent<HTMLElement>) {
  if (animationName !== "work") return
  for (const each of currentTarget.getAnimations({ subtree: true })) {
    if (each instanceof CSSAnimation && each.animationName === animationName) each.startTime = 0
  }
}

// Whoever works on the job right now or needs the user, beside the chat, as a terminal prints it. They are there to be watched, so
// none of them takes a click or the focus. Only the panel does, while there is more in it than it shows.
export const Agents = memo(function Agents() {
  const app = useApp(), { agents } = app, members = useStore(agents.running), panel = useRef<HTMLElement>(null), [first, end] = useLines(panel, line)
  const model = useValue(agents.outline, (outline) => outline?.nodes.get(lead)?.runs ?? "")
  const { branches, rows, checks, spots, lines } = grow(lead, members), waiting = waits(members, spots), room = Math.max(0, ...waiting.map(({ place }) => place + 1))
  // Whoever is back before its line has closed has only the new one.
  const left = useStore(agents.leaving).filter(({ key }) => !rows.some((row) => row.key === key))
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
    <aside className="agents" aria-label="Agents" ref={panel} tabIndex={scrolls ? 0 : -1} onAnimationStart={keepStep}>
      {first > 0 && <More side="above" members={members.filter((member) => at(member) <= first)} />}
      <div className="agents-tree" style={{ "--room": room }}>
        <p className="agents-lead"><span className="strong">Orchestrator</span>{model && <><span className="unseen">, </span><span className="quiet">{model}</span></>}</p>
        <ul role="list" className="branches" aria-label="Agents">
          {branches.map((branch) => <Twig key={branch.key} branch={branch} members={members} />)}
          {checks.length > 0 && <li style={{ "--lines": 1 }}><span className="unseen">{checks.length} to check: {checks.map(({ title }) => title).join(", ")}</span></li>}
        </ul>
        {[...rows, ...left].toSorted((a, b) => natural.compare(a.key, b.key)).map((row) => (
          <Line key={row.key} member={row.member} above={row.above} depth={row.depth} lines={row.lines} reach={row.reach} starts={row.below.length > 0} leaves={left.includes(row)} />
        ))}
        {checks.length > 0 && (
          <p className="agents-checks" style={{ "--above": lines - 1, "--reach": lines - 1 - (branches.at(-1)?.above ?? lines - 1) }} aria-hidden>
            <span key={checks.length} className="new">{checks.length} to check</span>
          </p>
        )}
        <svg className="agents-waits" aria-hidden>{waiting.map((wait) => <Waits key={wait.key} wait={wait} room={room} />)}</svg>
        <Letters spots={spots} flights={agents.flights} />
      </div>
      {end <= lines && <More side="below" members={members.filter((member) => at(member) >= end - 2)} />}
    </aside>
  )
})

// The room of an agent in the tree. A screen reader gets one sentence for each, as a single text, and nothing of the drawing.
function Twig({ branch: { member, lines, below }, members }: { branch: Branch<Member>; members: readonly Member[] }) {
  const { title, model, state, now } = member, node = useRef<HTMLSpanElement>(null), after = awaited(member, members)
  const does = now && ", " + now, needs = after.length ? ", waits for " + after.map((other) => other.title).join(", ") : ""
  useEffect(() => {
    if (stuck(state)) node.current?.scrollIntoView({ block: "nearest" })
  }, [state])
  return (
    <li style={{ "--lines": lines }}>
      <span className="unseen" ref={node}>{`${title}${model && ", " + model}: ${agentWords[state]}${does}${needs}`}</span>
      {below.length > 0 && <ul role="list" className="branches" aria-label={"Agents of " + title}>{below.map((branch) => <Twig key={branch.key} branch={branch} members={members} />)}</ul>}
    </li>
  )
}

// Sorts the agents by their keys, t2 before t10.
const natural = new Intl.Collator("en", { numeric: true })

// What there is to see of an agent. The title has the first line, because that is what the user looks for. All of them stand side
// by side in the document, sorted by key, and only `--above` says where. So nothing in them starts anew when they change places,
// one can still be drawn while it leaves, and what happens to one agent renders its line alone.
const Line = memo(function Line({ member, above, depth, lines, reach, starts, leaves }: Omit<Branch<Member>, "key" | "parent" | "below"> & { starts: boolean; leaves: boolean }) {
  const { title, model, state, now, share, works, since } = member
  return (
    <div
      className="agent" data-state={state} data-works={works || undefined} data-share={share === undefined ? "unknown" : undefined} data-starts={starts || undefined}
      data-leaves={leaves || undefined} style={{ "--above": above, "--depth": depth, "--lines": lines, "--reach": reach }} aria-hidden
    >
      <Sign key={state + works} state={state} share={share} /><span className="agent-name cut">{title}</span>{state !== "working" && <span key={state} className="state new" data-state={state}>{agentWords[state].toLowerCase()}</span>}
      {(model || now) && <span className="agent-does"><span className="agent-model">{model}{model && now && " · "}</span>{now && <Printed text={now} />}{since !== undefined && <Lasting since={since} />}</span>}
    </div>
  )
})

// How long it has been at the same step. While the time goes on, only this renders again.
function Lasting({ since }: { since: number }) {
  const text = useValue(useApp().agents.time, (time) => lasting(time - since))
  return text && <span className="agent-lasting">{text}</span>
}

// To the right of the agents, where 0 is the end of their lines. Where it crosses another connector, that one has a gap. Every
// part of it goes along with the line where it ends.
function Waits({ wait: { from, to, top, bottom, place }, room }: { wait: Wait; room: number }) {
  const x = -(place + 0.5) * cell, start = -room * cell - 4
  const lines = (
    <>
      <path d={`M${x} 0V1`} style={{ transform: `${down(top)} scaleY(${bottom - top})` }} />
      {[...from, ...to].map(({ key, y }) => <path key={key} d={`M${start} 0H${x}`} style={{ transform: down(y) }} />)}
    </>
  )
  return (
    <g>
      <g className="gap">{lines}</g>{lines}
      {to.map(({ key, y }) => <g key={key} className="arrow" style={{ transform: down(y) }}><CaretLeftIcon x={start - 8} y={-6} size={12} weight="fill" /></g>)}
    </g>
  )
}

const down = (y: number) => `translateY(${y}px)`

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
export function Tally() {
  const members = useStore(useApp().agents.running)
  return <p className="tally mono"><Sums members={members} noun>{members.some(({ works }) => works) && <Sign state="working" />}</Sums></p>
}

// How many agents are in each state. Those who are stuck come first and have a name. Where the room ends, the others go first, and
// `children` stand before them.
function Sums({ members, noun = false, children }: { members: readonly Member[]; noun?: boolean; children?: ReactNode }) {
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
      {children}
      <span className="cut">{others.map(({ state, n, words }, i) => (
        <Fragment key={state}>{i > 0 && ", "}<span className="state" data-state={state}>{number(n, !i && !named.length)}{words}</span></Fragment>
      ))}</span>
    </>
  )
}
