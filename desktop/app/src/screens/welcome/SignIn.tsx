// The sign-in with Google, wherever the window asks for it. docs/account.md says what is kept online.
import { useEffect, useRef, type MouseEvent } from "react"
import type { Account } from "../../state/account"
import { useStore } from "../../state/use"
import { useApp } from "../../window/app"
import { Sign } from "../../parts/Sign"
import { product } from "../../product"
import { Button } from "../../parts/Button"
import "./sign-in.css"

export const kept = `Online, ${product} keeps only your email address and what the sign-in needs with it.`

// Where it stands, and before anything has happened what the reader should know. It is there from the start, or nobody would
// hear the first news.
export function Progress({ account, before = "" }: { account: Account; before?: string }) {
  const { email, waiting, status: { text, bad } } = useStore(account.state), sign = email ? "finished" : waiting ? "working" : bad && "failed"
  return <p className="sign-in-news" role="status">{sign && <Sign state={sign} />}<span>{email ? "Signed in as " + email : waiting ? "Continue in your browser." : text || before}</span></p>
}

// The next buttons come up in the same place, and a double click would press one of them too.
const once = (act: () => Promise<void>) => ({ detail }: MouseEvent) => {
  if (detail < 2) void act()
}

export function Continue({ account }: { account: Account }) {
  const { waiting } = useStore(account.state)
  if (!waiting) return <Button className="button main" onClick={once(account.signIn)}>Continue with Google</Button>
  return <><Button onClick={once(account.cancel)}>Cancel</Button><Button onClick={once(account.signIn)}>Open the page again</Button></>
}

// Stands in the place of the message box while nobody is signed in. All that is there to read stays, and what the user has
// written comes back with the message box.
export function SignIn() {
  const { account } = useApp(), own = useRef<HTMLElement>(null), { waiting } = useStore(account.state)
  // The message field is gone, or the button that led to the next step.
  useEffect(() => {
    if (document.activeElement === document.body) own.current?.focus({ focusVisible: false })
  })
  return (
    <section className="sign-in" ref={own} tabIndex={-1} aria-label="Sign in" aria-busy={waiting}>
      <div className="sign-in-text">
        <h2 className="strong">Nobody is signed in</h2>
        <Progress account={account} before="Agents finish what they work on, but nothing new starts." />
      </div>
      <div className="sign-in-end"><Continue account={account} /></div>
    </section>
  )
}
