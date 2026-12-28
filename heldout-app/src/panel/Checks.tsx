import { CheckIcon, CircleDashedIcon, XIcon } from "@phosphor-icons/react"
import type { Basis, Criterion } from "@app/bridge/data"
import { useMemo } from "react"
import { useStore } from "@app/state/use"
import { count } from "../lib/words"
import { useAll } from "../parts/hooks"
import type { Agent } from "../state/agents"
import type { Chat } from "../state/chat"

// What the Orchestrator checks, and what it found. For the Orchestrator itself, the checks of every agent.
export const Checks = ({ chat, agent }: { chat: Chat; agent: Agent }) => (
  <div className="panel-scroll" tabIndex={0} role="region" aria-label="Checks">
    {agent === chat.agents.lead ? <All chat={chat} /> : <Own chat={chat} agent={agent} />}
  </div>
)

const fails = ({ result, stale }: Criterion) => result === "fail" && !stale

// Agents with a failed check come first.
function All({ chat }: { chat: Chat }) {
  const list = useStore(chat.agents.list), stores = useMemo(() => list.map(({ checks }) => checks), [list]), all = useAll(stores)
  const failed = (agent: Agent) => Number(agent.checks.get().some(fails))
  return (
    <>
      <p className="checks-head"><b className="number">{summary(all.flat())}</b><span className="quiet">The agents never see them.</span></p>
      {[...list].sort((a, b) => failed(b) - failed(a)).map((agent) => <Group key={agent.key} chat={chat} agent={agent} />)}
    </>
  )
}

const passes = ({ result, stale }: Criterion) => result === "pass" && !stale
const summary = (checks: readonly Criterion[]) =>
  checks.some(({ result }) => result) ? `${checks.filter(passes).length} of ${checks.length} passed` : count(checks.length, "check")

function Own({ chat, agent }: { chat: Chat; agent: Agent }) {
  const checks = useStore(agent.checks), { parent, title } = useStore(agent.row)
  if (!checks.length) return <p className="quiet empty">{chat.agents.name(parent!)} started this agent and checks its work. The Orchestrator checks what {chat.agents.name(parent!)} hands in.</p>
  return (
    <>
      <p className="checks-head"><b className="number">{summary(checks)}</b><span className="quiet">{title} never sees them.</span></p>
      <List checks={checks} />
    </>
  )
}

function Group({ chat, agent }: { chat: Chat; agent: Agent }) {
  const checks = useStore(agent.checks), { title } = useStore(agent.row)
  if (!checks.length) return null
  return (
    <section className="group">
      <h3 className="group-head"><button type="button" className="link" onClick={() => chat.show({ agent: agent.key, tab: "checks" }, true)}>{title}</button><span className="quiet small number">{summary(checks)}</span></h3>
      <List checks={checks} />
    </section>
  )
}

const results = { pass: ["Passed", CheckIcon], fail: ["Failed", XIcon], open: ["Not checked yet", CircleDashedIcon], stale: ["To check again", CircleDashedIcon] } as const

const List = ({ checks }: { checks: readonly Criterion[] }) => (
  <ul className="checks">
    {checks.map(({ id, pass, check, basis, result, evidence, stale }) => {
      const state = stale ? "stale" : result === "pass" || result === "fail" ? result : "open", [word, Sign] = results[state]
      return (
        <li key={id} data-result={state}>
          <Sign className="check-sign" />
          <h4>{pass}</h4>
          <span className="check-word small">{word}</span>
          <div className="check-more">
            {evidence && !stale && <p>{evidence}</p>}
            <p className="quiet small">{check} {basis && source(basis)}</p>
          </div>
        </li>
      )
    })}
  </ul>
)

// Where a check comes from.
function source({ kind, text }: Basis) {
  switch (kind) {
    case "words": return `From your request: “${text}”.`
    case "answer": return `From your answer: “${text}”.`
    case "project": return <>From <code>{text}</code>.</>
    default: return "Good practice."
  }
}
