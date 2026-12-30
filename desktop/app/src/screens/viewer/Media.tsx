import { useApp } from "../../window/app"
import { useCallback, useEffect, useId, useState } from "react"
import { decode, type Preview } from "../../lib/preview"
import { Button } from "../../parts/Button"
import { Card } from "./Card"

type Media = Extract<Preview, { url: string }>

// A picture as large as the pane allows. Its button shows it as large as it is.
export function Picture({ preview: { url, card }, zoom, title }: { preview: Media; zoom: boolean; title: string }) {
  const { viewer } = useApp(), [size, setSize] = useState<readonly [width: number, height: number] | null>(null), [broken, setBroken] = useState(false)
  if (broken) return <Card preview={card} />
  return (
    <figure className="picture" data-zoom={zoom || undefined}>
      <img src={url} alt={title} onError={() => setBroken(true)} onLoad={({ currentTarget: { naturalWidth, naturalHeight } }) => setSize([naturalWidth, naturalHeight])} />
      <figcaption className="quiet small">
        <span className="number">{size && size[0] > 0 && `${size[0]} × ${size[1]} px`}</span>
        <Button className="bar-button" onClick={() => viewer.zoom()}>{zoom ? "Fit to the pane" : "Actual size"}</Button>
      </figcaption>
    </figure>
  )
}

const clock = (seconds: number) => (seconds < 10 ? seconds.toFixed(1) + " s" : `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`)

// The web view brings the controls.
export function Player({ preview: { kind, url, card }, title }: { preview: Media; title: string }) {
  const [length, setLength] = useState(0), [broken, setBroken] = useState(false)
  // A small file tells its length, or that it is broken, before React listens. So it comes once the player is on the page.
  const load = useCallback((node: HTMLMediaElement | null) => {
    if (node) node.src = url
  }, [url])
  if (broken) return <Card preview={card} />
  const own = { ref: load, controls: true, "aria-label": title, onError: () => setBroken(true), onLoadedMetadata: ({ currentTarget: { duration } }: { currentTarget: HTMLMediaElement }) => setLength(Number.isFinite(duration) ? duration : 0) }
  return (
    <figure className="player">
      {/* It is a file of a project, which brings no captions. */}
      {/* oxlint-disable-next-line jsx-a11y/media-has-caption */}
      {kind === "video" ? <video {...own} /> : <audio {...own} />}
      {length > 0 && <figcaption className="quiet small number">{clock(length)}</figcaption>}
    </figure>
  )
}

const samples: readonly (readonly [size: number, text: string])[] = [
  [44, "Aa Bb Cc 123"], [26, "The quick brown fox jumps over the lazy dog"], [17, "ABCDEFGHIJKLMNOPQRSTUVWXYZ abcdefghijklmnopqrstuvwxyz"],
  [17, "0123456789 !?&@#%()[]{}/*+=.,:;"], [17, "ÀÉÎÕÜ àéîõü ñ ç ß Ω λ π Ж я"],
]

// The policy of the page allows no font from an address, so it goes in as bytes.
export function Font({ preview: { url, card } }: { preview: Media }) {
  const name = "font" + useId().replaceAll(/\W/g, ""), [state, setState] = useState<"loading" | "ready" | "broken">("loading")
  useEffect(() => {
    const face = new FontFace(name, decode(url.slice(url.indexOf(",") + 1)).buffer)
    document.fonts.add(face)
    face.load().then(() => setState("ready"), () => setState("broken"))
    return () => void document.fonts.delete(face)
  }, [name, url])
  if (state === "broken") return <Card preview={card} />
  return state === "ready" && <div className="specimen" style={{ fontFamily: name }}>{samples.map(([size, text]) => <p key={text} style={{ fontSize: size }}>{text}</p>)}</div>
}
