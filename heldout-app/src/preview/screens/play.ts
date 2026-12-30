// Begins what an address names, and brings a screen into the state that it is there for.
import { pageTimers } from "@app/lib/clock"
import type { Appearance } from "@app/state/settings"
import type { Store } from "@app/state/store"
import { follow, type Address } from "../address"
import { starting } from "../chats/all"
import { begin, type Session } from "../session"
import { prepare } from "./made"
import { places, type Scene } from "./scenes"

// The one that an address names. A chat has none.
export function sceneAt({ chat, state }: Address): Scene | undefined {
  const scenes = places.find(({ screen }) => screen === chat)?.scenes
  return scenes?.find((scene) => scene.state === state) ?? scenes?.[0]
}

// The running job goes on behind a screen. Behind a scripted reply or waiting messages, there is a chat that stands still.
export function start(address: Address, appearance: Store<Appearance>): { session: Session; scene: Scene | undefined } {
  const scene = sceneAt(address), { first, busy, waiting } = scene?.options ?? {}
  const chat = !scene ? address.chat : scene.chat ?? (first ? "new" : busy || waiting ? "plain" : "run")
  return { scene, session: begin(starting({ ...address, chat }), appearance, prepare(scene?.options)) }
}

// Once the app has its chat, the scene opens its screen. Until the returned function is called, the address follows the window.
export function play(session: Session, scene?: Scene) {
  const stops: (() => void)[] = [], until = (stop: () => void) => stops.push(stop)
  let over = false
  const go = async () => {
    await session.ready
    if (over) return
    scene?.play?.(session)
    press(scene?.clicks ?? [], until)
    // The first page of a scene is the one that the address names.
    until(follow(session.app))
  }
  void go()
  return () => {
    over = true
    for (const stop of stops) stop()
  }
}

const named = (node: HTMLElement) => (node.getAttribute("aria-label") ?? document.getElementById(node.getAttribute("aria-labelledby") ?? "")?.textContent ?? node.textContent).trim()

// Presses buttons by their names, each one once it is there.
function press([name, ...rest]: readonly string[], until: (stop: () => void) => void) {
  if (!name) return
  const look = () => {
    const button = [...document.querySelectorAll<HTMLElement>("button, [role=menuitem], [role=menuitemradio]")].find((node) => named(node) === name)
    if (button?.ariaDisabled === "true" || !button) return until(pageTimers.later(30, look))
    // A real click takes the focus too, which is where a dialog gives it back.
    button.focus({ focusVisible: false })
    button.click()
    press(rest, until)
  }
  look()
}
