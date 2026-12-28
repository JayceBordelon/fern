import { ArrowLeftIcon, XIcon } from "@phosphor-icons/react"
import { Tabs } from "@base-ui/react/tabs"
import { useEffect, useRef, type ReactNode } from "react"
import { duration } from "@app/lib/activity"
import { useStore } from "@app/state/use"
import { dollars } from "../lib/words"
import { IconButton } from "../parts/Button"
import { Mark } from "../parts/Mark"
import { State } from "../parts/State"
import { useAll, useElapsed, useStreamed } from "../parts/hooks"
import type { Agent } from "../state/agents"
import type { Chat, Tab, View } from "../state/chat"
import { Activity } from "./Activity"
import { Changes } from "./Changes"
import { Checks } from "./Checks"
import { Divider } from "./Divider"
import "./panel.css"

const names: Record<Tab, string> = { activity: "Activity", changes: "Changes", checks: "Checks" }

// What is open beside the conversation: one agent, or the work of all of them for the Orchestrator.
export function Panel({ chat, view, size }: { chat: Chat; view: View; size: number }) {
  const agent = chat.agents.get(view.agent)!, row = useStore(agent.row), { past, opened } = useStore(chat.panel), before = past.at(-1)
  const lead = agent === chat.agents.lead, tabs: Tab[] = lead ? ["changes", "checks"] : ["activity", "changes", "checks"]
  const panel = useRef<HTMLElement>(null)
  // The keyboard goes on in what has just opened, and the arrow keys change the tab at once.
  useEffect(() => {
    panel.current!.querySelector<HTMLElement>("[role=tab][aria-selected=true]")!.focus()
  }, [opened])
  return (
    <aside ref={panel} className="panel" style={{ width: size }} aria-label={row.title}>
      <Divider size={size} />
      <header className="bar panel-bar">
        {before && <button type="button" className="fold back" onClick={chat.back}><ArrowLeftIcon /><span className="cut">{chat.agents.name(before.agent)}</span></button>}
        <Mark row={row} size={26} /><h2 className="strong cut">{row.title}</h2>
        <IconButton label="Close panel" keys="⌘J" icon={XIcon} onClick={chat.close} className="last" />
      </header>
      <Head chat={chat} agent={agent} lead={lead} />
      <Tabs.Root className="panel-tabs" value={view.tab} onValueChange={(tab) => chat.turn(tab as Tab)}>
        <Tabs.List className="tabs" activateOnFocus>
          {tabs.map((tab) => <Tabs.Tab key={tab} value={tab} className="tab">{names[tab]}</Tabs.Tab>)}
          <Tabs.Indicator className="tab-line" />
        </Tabs.List>
        {!lead && <Tabs.Panel value="activity" className="panel-body"><Activity key={agent.key} chat={chat} agent={agent} /></Tabs.Panel>}
        <Tabs.Panel value="changes" className="panel-body"><Changes key={agent.key} chat={chat} agent={agent} view={view} /></Tabs.Panel>
        <Tabs.Panel value="checks" className="panel-body"><Checks key={agent.key} chat={chat} agent={agent} /></Tabs.Panel>
      </Tabs.Root>
    </aside>
  )
}

// What this agent does now, and what it is and costs.
function Head({ chat, agent, lead }: { chat: Chat; agent: Agent; lead: boolean }) {
  const row = useStore(agent.row), say = useStreamed(row.say, chat.time), time = useElapsed(row, chat.time, duration)
  return (
    <div className="panel-head">
      <p className="now"><State row={row} /><span className="quiet">{say}</span></p>
      <dl className="facts">
        <Fact name="Time">{time || "Not started"}</Fact>
        <Fact name="Model">{row.model}, {row.effort.toLowerCase()}</Fact>
        {lead ? <Total chat={chat} /> : <Fact name="Cost">{dollars(row.cost)}</Fact>}
        {!lead && <Fact name="Started by"><button type="button" className="link" onClick={() => chat.show({ agent: row.parent!, tab: row.parent === "lead" ? "changes" : "activity" }, true)}>{chat.agents.name(row.parent!)}</button></Fact>}
      </dl>
    </div>
  )
}

const Fact = ({ name, children }: { name: string; children: ReactNode }) => <div><dt>{name}</dt><dd className="number">{children}</dd></div>

function Total({ chat }: { chat: Chat }) {
  const list = useStore(chat.agents.list), rows = useAll(list.map(({ row }) => row))
  return <Fact name="Cost with all agents">{dollars(rows.reduce((sum, { cost }) => sum + cost, 0))}</Fact>
}
