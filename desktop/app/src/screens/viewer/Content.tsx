import { useApp } from "../../window/app"
// Draws a file by its kind. All of it comes from elsewhere: text stays text, and a page or a picture stands where it cannot run
// anything or load anything.
import type { ReactNode, RefObject } from "react"
import type { Preview } from "../../lib/preview"
import type { Shown } from "../../state/viewer"
import { Button } from "../../parts/Button"
import { placed } from "../parts/placed"
import { Strip } from "../parts/Rows"
import { Card } from "./Card"
import { Changes } from "./Changes"
import { Formatted } from "./Formatted"
import { Font, Picture, Player } from "./Media"
import { Notebook } from "./Notebook"
import { Source } from "./Source"

type Of<Kind extends Preview["kind"]> = Extract<Preview, { kind: Kind }>

export function Content({ shown: { item, title, preview }, paper }: { shown: Shown; paper: RefObject<HTMLElement | null> }): ReactNode {
  const path = item.path ?? ""
  switch (preview.kind) {
    case "notice": return path ? <Notice text={preview.text} /> : <p className="quiet none">{preview.text}</p>
    case "diff": return <Changes preview={preview} />
    case "source": return <Source key={path} path={path} lines={preview.lines} item={item} paper={paper} />
    case "markdown": return <Formatted text={preview.text} />
    case "html": return <iframe className="page" title={preview.title || title} sandbox="" srcDoc={preview.page} />
    // A sandbox would turn off the PDF view of the system. The page of the app is out of reach for it either way.
    // oxlint-disable-next-line react/iframe-missing-sandbox
    case "pdf": return <iframe className="page" title={title} src={preview.url} />
    case "image": return <Picture key={preview.url} preview={preview} zoom={!!item.zoom} title={title} />
    case "audio": case "video": return <Player key={preview.url} preview={preview} title={title} />
    case "font": return <Font key={preview.url} preview={preview} />
    case "notebook": return <Notebook cells={preview.cells} />
    case "table": return <Table preview={preview} />
    case "archive": return <Archive preview={preview} />
    case "document": return <div className="reply">{placed(preview.paragraphs).map(({ item: text, place }) => (text.trim() ? <p key={place}>{text}</p> : null))}</div>
    case "binary": return <Card preview={preview} />
  }
}

// Why there is nothing to see. The file can be there the next time, or the daemon answers again.
function Notice({ text }: { text: string }) {
  const { viewer } = useApp()
  return <Strip text={text}><Button onClick={() => viewer.refresh()}>Reload</Button></Strip>
}

const Table = ({ preview: { head, rows } }: { preview: Of<"table"> }) => (
  <table className="cells">
    <thead><tr>{placed(head).map(({ item, place }) => <th key={place} scope="col">{item}</th>)}</tr></thead>
    <tbody>{placed(rows).map(({ item: row, place }) => <tr key={place} data-row={place}>{placed(row).map(({ item: { text, number }, place: n }) => <td key={n} className={number ? "number" : undefined}>{text}</td>)}</tr>)}</tbody>
  </table>
)

const Archive = ({ preview: { entries } }: { preview: Of<"archive"> }) => (entries.length ? (
  <ul role="list" className="archive mono">{placed(entries).map(({ item: { folder, name, size }, place }) => <li key={place} data-row={place}><span className="archive-name"><span className="quiet">{folder}</span>{name}</span><span className="quiet number">{size}</span></li>)}</ul>
) : <p className="quiet none">This archive is empty.</p>)
