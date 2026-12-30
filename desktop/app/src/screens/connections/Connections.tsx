import { Meter } from "@base-ui/react/meter"
import { useEffect } from "react"
import type { ClientSignIn, Harness, PlanLimit } from "../../bridge/data"
import type { Client } from "../../state/clients"
import type { ClientState, ServerRow, Tone } from "../../state/connections"
import { useStore } from "../../state/use"
import { useApp } from "../../window/app"
import type { AgentState } from "../../lib/words"
import { count } from "../../lib/words"
import { Sign } from "../../parts/Sign"
import { product } from "../../product"
import { Button } from "../../parts/Button"
import { Copy } from "../parts/Copy"
import { Group, Row, Ticks } from "../parts/Rows"
import "./connections.css"

// How to get each client and how to sign in to it, in a terminal.
const commands: Record<Harness, { install: string; login: string }> = {
  claude: { install: "npm install -g @anthropic-ai/claude-code", login: "claude auth login" },
  codex: { install: "npm install -g @openai/codex", login: "codex login" },
  agy: { install: "brew install --cask antigravity-cli", login: "agy login" },
}
const harnesses: readonly Harness[] = ["claude", "codex", "agy"]

// The programs that run the models, and the MCP servers that each of them brings.
export function Connections() {
  const { session, clients } = useApp(), servers = useStore(session.connections.state), known = useStore(clients.state), { driver } = useStore(session.state)
  useEffect(() => clients.load(), [clients])
  // The one of this chat comes first.
  const order = harnesses.toSorted((a, b) => Number(b === driver) - Number(a === driver))
  function check(harness: Harness) {
    void clients.check(harness)
    void session.connections.check(harness)
  }
  return (
    <>
      <p className="quiet about">{product} runs every model through its own client, with your sign-in there. Checking a client can start its MCP servers.</p>
      {order.map((harness) => <ClientGroup key={harness} harness={harness} servers={servers[harness]} client={known[harness]} onCheck={() => check(harness)} />)}
    </>
  )
}

interface ClientProps {
  harness: Harness
  servers: ClientState
  client: Client
  onCheck: () => void
}

function ClientGroup({ harness, servers, client: { signIn, limits, checking }, onCheck }: ClientProps) {
  const { name, at, notices, hints } = servers, busy = checking || servers.checking
  return (
    <Group title={name} end={
      <>
        <span className="quiet small as-of" role="status">{busy ? "Checking…" : at ? "As of " + new Date(at).toLocaleTimeString("en-GB", { timeStyle: "short" }) : ""}</span>
        <Button className="bar-button" aria-label={"Check " + name} aria-disabled={busy} onClick={() => !busy && onCheck()}>Check</Button>
      </>
    }>
      {signIn && <Account harness={harness} name={name} signIn={signIn} />}
      {signIn?.state === "signed-in" && limits.length > 0 && <Row label="Plan limits" note={<span className="limits" data-pools={limits.some(({ pool }) => pool) || undefined}>{limits.map((limit) => <Used key={(limit.pool ?? "") + limit.window} limit={limit} />)}</span>} />}
      {signIn?.state !== "missing" && <Servers servers={servers} />}
      {[...notices, ...(signIn?.state === "missing" ? [] : hints)].map((text) => <p key={text} className="quiet client-hint"><Ticks text={text} /></p>)}
    </Group>
  )
}

function Account({ harness, name, signIn }: { harness: Harness; name: string; signIn: ClientSignIn }) {
  const { install, login } = commands[harness]
  switch (signIn.state) {
    case "signed-in": return <Row label="Account" note={[signIn.who, signIn.plan].filter(Boolean).join(" · ")}><Said state="finished" text="Signed in" /></Row>
    case "signed-out": return <Row label="Account" note={<Command text={login} before="Sign in once in a terminal, then check again." />}><Said state="asks" text="Signed out" /></Row>
    case "missing": return <Row label="Program" note={<Command text={install} before={`To use its models, install ${name} in a terminal, then check again.`} />}><Said state="queued" text="Not installed" /></Row>
    case "failed": return <Row label="Account" problem={signIn.reason} />
  }
}

const Said = ({ state, text }: { state: AgentState; text: string }) => <span className="stands mono"><Sign state={state} /><span className="state" data-state={state}>{text}</span></span>

const Command = ({ before, text }: { before: string; text: string }) => <>{before}<span className="to-type"><code>{text}</code><Copy text={text} label={"Copy the command " + text} /></span></>

const windows: Record<PlanLimit["window"], string> = { "5h": "5 hours", week: "Week" }

function Used({ limit: { pool, window, used, resetsAt } }: { limit: PlanLimit }) {
  const share = Math.round(used), resets = resetsAt ? "resets " + new Date(resetsAt).toLocaleString("en-US", { weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }) : ""
  return (
    <Meter.Root className="limit" value={share} getAriaValueText={() => `${share}% used`}>
      <Meter.Label className="limit-name">{pool && pool + " · "}{windows[window]}</Meter.Label>
      <Meter.Track className="limit-track"><Meter.Indicator className="limit-used" /></Meter.Track>
      <span className="number">{share >= 100 ? "used up" : share + "% used"}</span>
      <span className="limit-resets number">{resets}</span>
    </Meter.Root>
  )
}

const tones: Record<Tone, AgentState> = { "": "queued", on: "finished", act: "asks", bad: "failed" }

function Servers({ servers: { summary, also, tone, rows } }: { servers: ClientState }) {
  return (
    <div className="servers">
      <div className="servers-top"><span>MCP servers</span>{also && <span className="quiet mono">{also}</span>}{tone ? <Said state={tones[tone]} text={summary} /> : <span className="quiet mono">{summary}</span>}</div>
      {rows.length > 0 && <ul role="list" className="branches mono">{rows.map((row) => <ServerLine key={row.id} row={row} />)}</ul>}
    </div>
  )
}

const ServerLine = ({ row: { label, source, text, tone, step, count: tools } }: { row: ServerRow }) => (
  <li>
    <div className="server"><Sign state={tones[tone]} /><span>{label}</span>{source && <span className="quiet">{source}</span>}{tools !== undefined && <span className="quiet">{count(tools, "tool")}</span>}<span className="state" data-state={tones[tone]}>{text}</span></div>
    {step && <p className="quiet step-next"><Ticks text={step} /></p>}
  </li>
)
