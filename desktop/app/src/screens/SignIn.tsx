// Stands in the place of the chat while nobody is signed in. The agents go on behind it.
import { product } from "../product"

export const SignIn = () => (
  <main className="broken" data-tauri-drag-region>
    <h1 className="strong">Sign in to use {product}</h1>
    <p className="quiet">Run <code className="mono">fern login</code> in a terminal, then come back to this window.</p>
  </main>
)
