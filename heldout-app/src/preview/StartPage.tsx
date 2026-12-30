import type { Appearance } from "@app/state/settings"
import type { Store } from "@app/state/store"
import { useStore } from "@app/state/use"
import { product } from "@app/product"
import { Segments, type Options } from "@app/screens/parts/Rows"
import { places } from "./screens/scenes"

const chats = [
  ["run", "Running job"], ["question", "Waits for your answer"], ["returned", "Work sent back"], ["failed", "Failed agent"], ["finished", "Finished job"], ["plain", "Without agents"], ["many", "Twelve agents"], ["new", "Without a message"],
] as const
const looks: Options<"dark" | "light"> = [["dark", "Dark"], ["light", "Light"]]

// Every address of the preview.
export function StartPage({ appearance }: { appearance: Store<Appearance> }) {
  const look = useStore(appearance)
  return (
    <main className="start-page">
      <header>
        <h1>{product} preview</h1>
        <Segments label="Theme" value={look === "light" ? "light" : "dark"} options={looks} onChange={(value) => appearance.set(value)} />
        <p className="quiet">All data is made up. No agent runs, and nothing leaves your computer.</p>
      </header>
      <div className="start-places">
        <Place label="Chats" links={chats.map(([id, label]) => ["#/" + id, label])} />
        {places.map(({ screen, label, scenes }) => <Place key={screen} label={label} links={scenes.map(({ state, label: name }) => [`#/${screen}${state && "?state=" + state}`, name])} />)}
      </div>
    </main>
  )
}

const Place = ({ label, links }: { label: string; links: readonly (readonly [address: string, name: string])[] }) => (
  <section>
    <h2>{label}</h2>
    <ul role="list">{links.map(([address, name]) => <li key={address}><a href={address}>{name}</a></li>)}</ul>
  </section>
)
