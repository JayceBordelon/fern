// Everything over the chat and beside it, from the bottom to the top.
import { useStore } from "../state/use"
import { useApp } from "../window/app"
import { Output } from "./output/Output"
import { PageView } from "./PageView"
import { useCovered, useRoom } from "./parts/hooks"
import { Welcome } from "./welcome/Welcome"

export default function Stage() {
  const { screens } = useApp(), page = useStore(screens.page), printout = useStore(screens.printout), first = useStore(screens.welcome)
  // An output stands beside the chat where there is room for both.
  const beside = useRoom() && !printout?.wide
  useCovered(!!page || (!beside && !!printout), first)
  return (
    <>
      {printout && <Output printout={printout} beside={beside} inert={first || (!!page && !beside)} />}
      {page && <PageView page={page} inert={first} />}
      {first && <Welcome />}
    </>
  )
}
