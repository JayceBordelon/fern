// Settings and the screens next to it. They stand in one frame, so the bar stays while the user goes from one to the other.
import { useStore } from "../state/use"
import { Guard } from "../parts/Guard"
import { Connections } from "./connections/Connections"
import { History } from "./history/History"
import { Button } from "../parts/Button"
import { Close, Frame, Sheet } from "./parts/Frame"
import { Problem } from "./parts/Rows"
import { Personalization } from "./personalization/Personalization"
import { pages, type Page } from "../state/screens"
import { useApp } from "../window/app"
import { Settings } from "./settings/Settings"

const views: Record<Page, () => React.ReactNode> = { settings: Settings, personalization: Personalization, history: History, connections: Connections }

export function PageView({ page, inert }: { page: Page; inert: boolean }) {
  const { screens } = useApp(), View = views[page], label = pages.find(([name]) => name === page)?.[1] ?? ""
  // The log that was open last is still open.
  const list = useStore(screens.log), show = (name: Page) => (name === "history" ? screens.open(name, { list }) : screens.open(name))
  return (
    <Frame label={label} inert={inert} bar={
      <>
        <nav className="tabs" aria-label="Screens">
          {pages.map(([name, text]) => <Button key={name} className="tab" data-label={text} aria-current={name === page ? "page" : undefined} onClick={() => show(name)}>{text}</Button>)}
        </nav>
        <span className="bar-end"><Close onClick={screens.close} /></span>
      </>
    }>
      <Sheet key={page} label={label}><h1 className="unseen">{label}</h1><Guard fallback={<Problem text="An error stopped this screen. Close it and open it again." />}><View /></Guard></Sheet>
    </Frame>
  )
}
