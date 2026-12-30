import { ArrowRightIcon, ArrowSquareOutIcon } from "@phosphor-icons/react"
import { useEffect, useState } from "react"
import { awakeNote, type Appearance } from "../../state/settings"
import { useStore } from "../../state/use"
import { useApp } from "../../window/app"
import { ModelMenu } from "../../window/ModelMenu"
import { product } from "../../product"
import { Button } from "../../parts/Button"
import { useAttempt } from "../parts/hooks"
import { Group, Pick, Row, Segments, type Options } from "../parts/Rows"
import { Learning } from "../personalization/Learning"
import { Continue, kept, Progress } from "../welcome/SignIn"

export function Settings() {
  const { screens, session, settings } = useApp()
  useEffect(() => {
    settings.setOpen(true)
    void session.memory.refresh()
    return () => settings.setOpen(false)
  }, [session, settings])
  return (
    <>
      <Account />
      <Looks />
      <Orchestrator />
      <Learning end={<Button className="bar-button" onClick={() => screens.open("personalization")}>Notes and suggestions<ArrowRightIcon /></Button>} />
      <Permissions />
      <About />
    </>
  )
}

function Account() {
  const { account, ask } = useApp(), { email } = useStore(account.state), [problem, attempt] = useAttempt()
  const leave = () => ask(`Sign out of ${product}?`, "Agents finish what they work on, but nothing new starts until you sign in again. Chats, notes and settings stay on this computer.", "Sign out", () => attempt(account.signOut))
  return (
    <Group title="Account">
      {email === null ? <Row label="Nobody is signed in" note={<Progress account={account} before={kept} />}><Continue account={account} /></Row> : (
        <Row label={email ?? "Loading…"} note={kept} problem={problem}>{email && <Button onClick={leave}>Sign out…</Button>}</Row>
      )}
    </Group>
  )
}

const looks: Options<Appearance> = [["system", "Like the system"], ["dark", "Dark"], ["light", "Light"]]

function Looks() {
  const { appearance, settings } = useApp(), look = useStore(appearance), icon = useStore(settings.dockIcon)
  return (
    <Group title="Appearance">
      <Row label="Theme"><Segments label="Theme" value={look} options={looks} onChange={(value) => appearance.set(value)} /></Row>
      {/* Only macOS has one. */}
      {icon.value !== null && (
        <Row label="Dock icon" problem={icon.problem}><Segments label="Dock icon" value={icon.value} options={looks} disabled={icon.disabled} onChange={(value) => void settings.setDockIcon(value)} /></Row>
      )}
    </Group>
  )
}

function Orchestrator() {
  const { settings } = useApp(), [open, setOpen] = useState(false), { value, disabled, problem } = useStore(settings.awake)
  // A computer without a lid knows only on and off.
  const modes: Options<string> = value?.lid ? [["off", "Off"], ["open", "While the lid is open"], ["closed", "Also with the lid closed"]] : [["off", "Off"], ["open", "On"]]
  return (
    <Group title="Work">
      <Row label="Model of the Orchestrator" note="For this chat. The Orchestrator chooses the models of its agents itself."><ModelMenu open={open} onOpenChange={setOpen} /></Row>
      <Row label="Keep the computer awake" note={value ? awakeNote(value) : !problem && "Loading…"} problem={problem}>
        {value && <Pick label="Keep the computer awake" value={value.mode} options={modes} disabled={disabled} onChange={(mode) => void settings.setAwake(mode)} />}
      </Row>
    </Group>
  )
}

function Permissions() {
  const { ask, session } = useApp(), { grants, grantsLocked, tools } = useStore(session.state)
  const clear = () => ask("Clear the permissions of this chat?", "The client starts again. The chat and its agents stay.", "Clear and restart", session.replace)
  return (
    <Group title="Permissions" note={`Answers that hold for the whole chat. Permanent rules belong to the client and computer access to the system, and ${product} cannot revoke those.`}>
      {grants.length ? grants.map(({ text, scope }) => <Row key={text + scope} label={<code>{text}</code>} note={scope} />) : <p className="quiet none">None in this chat.</p>}
      {grants.length > 0 && (
        <Row label="Clear all of them" note={grantsLocked && "Wait until the Orchestrator has finished its reply."}>
          <Button aria-disabled={grantsLocked} onClick={() => !grantsLocked && clear()}>Clear…</Button>
        </Row>
      )}
      {tools && <Row label={tools} />}
    </Group>
  )
}

function About() {
  const { ask, settings, stopAll } = useApp(), translated = useStore(settings.translated), [problem, attempt] = useAttempt()
  const stop = () => ask(`Stop ${product} and all agents?`, "This ends the daemon, every reply and all agents, in every project. Chats stay.", "Stop all", () => attempt(stopAll))
  return (
    <Group title="About">
      {translated.shown && (
        <Row label={`This is the version of ${product} for Intel.`} note="The one for Apple silicon is faster on this Mac." problem={translated.problem}>
          <Button onClick={() => void settings.downloadNative()}>Download<ArrowSquareOutIcon /></Button>
        </Row>
      )}
      <WebPage page="privacy" label="Privacy" note="Who gets which data." />
      <WebPage page="terms" label="Terms" note="What you can expect." />
      <Row label={`Stop ${product}`} note="Ends the daemon and all agents." problem={problem}><Button onClick={stop}>Stop…</Button></Row>
    </Group>
  )
}

function WebPage({ page, label, note }: { page: "privacy" | "terms"; label: string; note: string }) {
  const { openPage } = useApp(), [problem, attempt] = useAttempt()
  return (
    <Row label={label} note={note} problem={problem}>
      <Button aria-label={`Open ${label} in the browser`} onClick={() => attempt(() => openPage(page))}>Open<ArrowSquareOutIcon /></Button>
    </Row>
  )
}
