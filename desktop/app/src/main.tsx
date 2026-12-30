import { IconContext } from "@phosphor-icons/react"
import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import "@fontsource-variable/geist/wght.css"
import "@fontsource-variable/geist-mono/wght.css"
import "./tokens.css"
import "./base.css"
import { tauri } from "./bridge/bridge"
import { mac } from "./lib/keys"
import { icons } from "./parts/icons"
import { product } from "./product"
import { App } from "./state/app"
import { followAppearance } from "./state/settings"
import { Window } from "./window/Window"

document.title = product
document.documentElement.toggleAttribute("data-lights", mac)
const root = document.getElementById("root"), app = new App({ bridge: tauri, appearance: followAppearance(document.documentElement) })
if (!root) throw new Error("index.html has no element with the id root")
createRoot(root).render(<StrictMode><IconContext value={icons}><Window app={app} /></IconContext></StrictMode>)
void app.start()
