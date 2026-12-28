import { IconContext } from "@phosphor-icons/react"
import { createRoot } from "react-dom/client"
import "@fontsource-variable/geist/wght.css"
import "@fontsource-variable/geist-mono/wght.css"
import { followAppearance } from "@app/state/settings"
import "./tokens.css"
import "./base.css"
import { Preview } from "./preview/Preview"

createRoot(document.getElementById("root")!).render(
  <IconContext value={{ size: 16, weight: "regular" }}><Preview appearance={followAppearance(document.documentElement)} /></IconContext>,
)
