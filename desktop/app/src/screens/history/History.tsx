import type { Log } from "../../state/screens"
import { useStore } from "../../state/use"
import { useApp } from "../../window/app"
import { Segments, type Options } from "../parts/Rows"
import { Events } from "./Events"
import { Failures } from "./Failures"
import "./history.css"

const logs: Options<Log> = [["events", "Event log"], ["failures", "Failure history"]]

// What happened in this project, and what went wrong.
export function History() {
  const { screens } = useApp(), log = useStore(screens.log)
  return (
    <>
      <div className="log-choice"><Segments label="History" value={log} options={logs} onChange={(list) => screens.open("history", { list })} /></div>
      {log === "events" ? <Events /> : <Failures />}
    </>
  )
}
