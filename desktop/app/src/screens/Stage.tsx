// Everything over the chat and beside it, from the bottom to the top.
import { useEffect, useState, type Dispatch, type SetStateAction } from "react"
import { useStore } from "../state/use"
import type { Viewer as ViewerStore } from "../state/viewer"
import { useValue } from "../parts/hooks"
import { useApp } from "../window/app"
import { Output } from "./output/Output"
import { PageView } from "./PageView"
import { useCovered, useRoom } from "./parts/hooks"
import { Offer } from "./viewer/Offer"
import { Viewer } from "./viewer/Viewer"
import { Welcome } from "./welcome/Welcome"

function count(viewer: ViewerStore, set: Dispatch<SetStateAction<number>>) {
  viewer.focus = () => set((times) => times + 1)
  viewer.closed = () => set(0)
  return () => {
    viewer.focus = viewer.closed = () => {}
  }
}

export default function Stage() {
  const { viewer, screens } = useApp(), page = useStore(screens.page), printout = useStore(screens.printout), first = useStore(screens.welcome)
  const open = useValue(viewer.state, (state) => state.open), wide = useValue(viewer.state, (state) => state.wide)
  // How often the user opened a file since the pane came up. One that the Orchestrator shows never takes the focus.
  const [asked, setAsked] = useState(0)
  useEffect(() => count(viewer, setAsked), [viewer])
  // A file or an output stands beside the chat where there is room for both.
  const beside = useRoom() && !(printout ? printout.wide : wide), pane = { beside, inert: first || (!!page && !beside) }
  useCovered(!!page || (!beside && (open || !!printout)), first)
  return (
    <>
      <Offer shown={!page && !printout && !open && !first} />
      {printout ? <Output printout={printout} {...pane} /> : open && <Viewer asked={asked} {...pane} />}
      {page && <PageView page={page} inert={first} />}
      {first && <Welcome />}
    </>
  )
}
