import { createRoot } from "react-dom/client"
import { tauri } from "./bridge/bridge"
import { product } from "./product"
import { App } from "./state/app"
import { useStore } from "./state/use"

const app = new App({ bridge: tauri })

function Conversation() {
  const { label } = useStore(app.session.conversation.status)
  return <main aria-label={product}>{label}</main>
}

document.title = product
createRoot(document.getElementById("root")!).render(<Conversation />)
void app.start()
