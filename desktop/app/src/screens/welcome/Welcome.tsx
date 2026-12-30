import { useEffect, useRef } from "react"
import { useStore } from "../../state/use"
import { useApp } from "../../window/app"
import { product } from "../../product"
import { Button } from "../../parts/Button"
import { useAttempt, useEntrance } from "../parts/hooks"
import { Problem } from "../parts/Rows"
import { Continue, kept, Progress } from "./SignIn"
import "./welcome.css"

// The first start. Nothing leads around it, because there is nothing to read yet, and nothing starts without a sign-in.
export function Welcome() {
  const { account, openPage, screens } = useApp(), { email, waiting } = useStore(account.state), step = email ? "done" : waiting ? "waiting" : "ready", [problem, attempt] = useAttempt()
  const screen = useRef<HTMLElement>(null), start = useRef<HTMLButtonElement>(null)
  useEntrance(screen)
  // The button that led here is gone, and whoever comes back from the browser goes on with Enter.
  useEffect(() => (step === "done" ? start : screen).current?.focus(), [step])
  return (
    <section className="welcome" role="main" ref={screen} tabIndex={-1} aria-label={"Welcome to " + product} data-tauri-drag-region>
      <div className="welcome-text">
        <span className="welcome-logo" role="img" aria-label={product} />
        <h1>{product} runs coding agents on your computer and checks their work.</h1>
        <div className="welcome-news"><Progress account={account} /></div>
        <div className="welcome-end">{email ? <Button className="button main" ref={start} onClick={() => screens.welcome.set(false)}>Start</Button> : <Continue account={account} />}</div>
        <p className="quiet">{kept}</p>
        <p className="quiet">For people of 16 or older. <Button className="link" onClick={() => attempt(() => openPage("privacy"))}>Privacy</Button> <Button className="link" onClick={() => attempt(() => openPage("terms"))}>Terms</Button></p>
        {problem && <Problem text={problem} />}
      </div>
    </section>
  )
}
