// The sign-in of the preview. It opens no browser.
import { BridgeError } from "@app/bridge/bridge"
import { pageTimers } from "@app/lib/clock"
import type { Answers } from "../host"

const cancelled = "The sign-in was cancelled."

export class MadeAccount {
  email: string | null
  private end = (_reason: string) => {}

  // Without `signedOut`, somebody is signed in. Otherwise somebody comes back from the browser after so many ms, or a text says
  // why nobody does.
  constructor(private readonly signedOut: number | string | undefined, private readonly opens: () => void) {
    this.email = signedOut === undefined ? "ada@example.com" : null
  }

  readonly answers: Answers = {
    account: () => (this.email ? { email: this.email } : null),
    sign_in: () => {
      // It takes the place of one that still waits.
      this.end(cancelled)
      this.opens()
      const { signedOut: ending = 4000 } = this
      return new Promise((done, fail) => {
        const refuse = (reason: string) => fail(new BridgeError(reason))
        if (typeof ending === "string") return refuse(ending)
        const stop = Number.isFinite(ending) && pageTimers.later(ending, () => {
          this.email = "ada@example.com"
          done(null)
        })
        this.end = (reason) => {
          if (stop) stop()
          refuse(reason)
        }
      })
    },
    sign_in_cancel: () => {
      this.end(cancelled)
      return null
    },
    sign_out: () => {
      this.email = null
      return null
    },
  }
}
