import type { Log } from "../../state/screens"
import { useStore } from "../../state/use"
import { useApp } from "../../window/app"
import { Segments, type Options } from "../parts/Rows"
import { Chats } from "./Chats"
import { Events } from "./Events"
import { Failures } from "./Failures"
import "./history.css"

const logs: Options<Log> = [["events", "Event log"], ["failures", "Failure history"], ["chats", "Earlier chats"]]

const views: Record<Log, () => React.ReactNode> = { events: Events, failures: Failures, chats: Chats }

// What happened in this project, what went wrong, and the chats before this one.
export function History() {
  const { screens } = useApp(), log = useStore(screens.log), View = views[log]
  return (
    <>
      <div className="log-choice"><Segments label="History" value={log} options={logs} onChange={(list) => screens.open("history", { list })} /></div>
      <View />
    </>
  )
}
