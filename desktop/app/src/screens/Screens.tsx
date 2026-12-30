import { lazy, Suspense, useState } from "react"
import { useValue } from "../parts/hooks"
import { useApp } from "../window/app"

// It loads once something opens. The window on the website never opens anything, so it leaves the screens out.
const Stage = lazy(() => import("./Stage"))

// Draws what is open over the chat and beside it.
export function Screens() {
  const { screens: { welcome, page, printout }, viewer } = useApp(), [loaded, setLoaded] = useState(false)
  const covers = [useValue(welcome, Boolean), useValue(page, Boolean), useValue(printout, Boolean), useValue(viewer.state, ({ open, offer }) => open || !!offer)]
  // What has closed gives the focus back, so the stage stays.
  if (!loaded && covers.some(Boolean)) setLoaded(true)
  return loaded && <Suspense><Stage /></Suspense>
}
