import { IconContext } from "@phosphor-icons/react"
import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import "@fontsource-variable/geist/wght.css"
import "@fontsource-variable/geist-mono/wght.css"
import { icons } from "@app/parts/icons"
import { followAppearance } from "@app/state/settings"
import "@app/tokens.css"
import "@app/base.css"
import { read } from "./preview/address"
import { Preview } from "./preview/Preview"
import { begin } from "./preview/session"

const root = document.getElementById("root"), appearance = followAppearance(document.documentElement)
if (!root) throw new Error("index.html has no element with the id root")

createRoot(root).render(
  <StrictMode>
    <IconContext value={icons}><Preview first={begin(read(), appearance)} appearance={appearance} /></IconContext>
  </StrictMode>,
)
