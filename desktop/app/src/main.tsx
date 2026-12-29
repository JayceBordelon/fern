import { createRoot } from "react-dom/client"
import { tauri } from "./bridge/bridge"
import { product } from "./product"
import { App } from "./state/app"
import { followAppearance } from "./state/settings"
import { Window } from "./window/Window"
import "./window/window.css"

document.title = product
followAppearance(document.documentElement)
const app = new App({ bridge: tauri })
createRoot(document.getElementById("root")!).render(<Window app={app} />)
void app.start()
