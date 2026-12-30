// Who is signed in, and the sign-in with Google. The shell does the work, and the daemon starts nothing without it. Of the
// person, the page learns the email address and nothing else.
import type { Bridge } from "../bridge/bridge"
import { Store } from "./store"

export interface AccountState {
  // Null while nobody is signed in, and undefined until the shell has said it for the first time.
  email: string | null | undefined
  // The page of Google is open in the browser.
  waiting: boolean
  // How the last attempt ended without a sign-in, as a sentence to show. It is bad unless the user ended it.
  status: { text: string; bad: boolean }
}

const quiet = { text: "", bad: false }

export class Account {
  readonly state = new Store<AccountState>({ email: undefined, waiting: false, status: quiet })
  // Only the newest request counts.
  private latest = 0
  private cancelled = false

  constructor(private readonly bridge: Bridge) {}

  private readonly ask = async () => (await this.bridge.invoke("account"))?.email ?? null

  // Signing out in a terminal, or a sign-in that the server ended, shows as soon as somebody looks. A shell without an answer
  // changes nothing.
  readonly check = async () => {
    if (this.state.get().waiting) return
    const token = ++this.latest, email = await this.ask().catch(() => undefined)
    if (email === undefined || token !== this.latest || email === this.state.get().email) return
    this.state.set({ email, waiting: false, status: quiet })
  }

  // Opens the page of Google, also once more while it waits.
  readonly signIn = async () => {
    const token = ++this.latest
    this.cancelled = false
    this.state.patch({ waiting: true, status: quiet })
    try {
      await this.bridge.invoke("sign_in")
      const email = await this.ask()
      if (token === this.latest) this.state.set({ email, waiting: false, status: quiet })
    } catch (reason) {
      if (token === this.latest) this.state.patch({ waiting: false, status: { text: String(reason), bad: !this.cancelled } })
    }
  }

  // The sign-in then ends with a reason.
  readonly cancel = async () => {
    this.cancelled = true
    await this.bridge.invoke("sign_in_cancel").catch(() => {})
  }

  // Rejects with a reason to show.
  readonly signOut = async () => {
    await this.bridge.invoke("sign_out")
    this.ended()
  }

  // Also for a daemon that refuses what needs a sign-in. A new one that is on its way goes on.
  readonly ended = () => {
    if (this.state.get().email === null) return
    this.latest++
    this.state.set({ email: null, waiting: false, status: quiet })
  }
}
