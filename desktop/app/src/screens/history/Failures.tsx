import { useEffect, type ReactNode } from "react"
import { clientName, modelName } from "../../lib/models"
import { useStore } from "../../state/use"
import { useApp } from "../../window/app"
import { product } from "../../product"
import { Button } from "../../parts/Button"
import { Group, Problem, Row, Status } from "../parts/Rows"

// What the store says when all went well.
const nothing = "No desktop failures recorded."

// What went wrong lately: the work of the agents by model, and the app itself.
export function Failures() {
  const { settings } = useApp(), { counts, problem } = useStore(settings.agentFailures), own = useStore(settings.failures)
  useEffect(() => {
    void settings.loadAgentFailures()
    void settings.loadFailures()
  }, [settings])
  return (
    <>
      <p className="quiet about">Counts and codes from this computer, without any text of a task.</p>
      <Counts title="Agents" note={`Mistakes of the agents${counts ? ` in the last ${counts.days} days` : ""}. The Orchestrator reads them before it chooses a model.`} counts={counts?.agents ?? {}}>
        {!counts && <Answer loading={!problem} problem={problem} onRetry={() => void settings.loadAgentFailures()} />}
      </Counts>
      {counts && <Counts title="Orchestrator" note={`Tasks that it described badly in the last ${counts.days} days. They do not count against the agent.`} counts={counts.briefs} />}
      <Group title={product} note="Failures of the app itself.">
        {!own.rows.length && (own.problem === nothing ? <p className="quiet none">None.</p> : <Answer loading={!own.problem} problem={own.problem} onRetry={() => void settings.loadFailures()} />)}
        {own.rows.map(({ at, harness, stage, code, count }) => (
          <Row key={[at, harness, stage, code].join()} label={<span className="mono">{stage} {code}</span>} note={[new Date(at).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" }), clientName(harness, harness)].join(" · ")}>
            {count > 1 && <span className="quiet number">{count} times</span>}
          </Row>
        ))}
      </Group>
    </>
  )
}

const Answer = ({ loading, problem, onRetry }: { loading: boolean; problem: string; onRetry: () => void }) => (
  <>
    <Status text={loading ? "Loading…" : ""} />
    {!loading && <Problem text={problem}><Button onClick={onRetry}>Try again</Button></Problem>}
  </>
)

interface CountsProps {
  title: string
  note: string
  counts: Readonly<Record<string, number>>
  // Stands in for the counts until there are some.
  children?: ReactNode
}

function Counts({ title, note, counts, children }: CountsProps) {
  const rows = Object.entries(counts).toSorted((a, b) => b[1] - a[1])
  return (
    <Group title={title} note={note}>
      {children || (rows.length ? <ul role="list">{rows.map(([model, count]) => <li key={model}><Row label={modelName(model)}><span className="number">{count}</span></Row></li>)}</ul> : <p className="quiet none">None.</p>)}
    </Group>
  )
}
