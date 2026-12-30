import { useEffect, useMemo, useRef, type ReactNode } from "react"
import { colorLine, fileSyntax, type Line } from "../lib/highlight"
import { Markdown as Tree } from "../lib/markdown"
import type { Preview } from "../lib/preview"
import { visibleText } from "../lib/text"
import { Code, Diff } from "../parts/Code"
import { LinkContext, Markdown } from "../parts/Markdown"
import type { Shown } from "../state/viewer"
import { useStore } from "../state/use"
import { useApp } from "./app"

export function FileView() {
  const { viewer } = useApp(), { open, canBack, canForward, busy, shown, problem } = useStore(viewer.state), node = useRef<HTMLElement>(null)
  useEffect(() => {
    viewer.focus = () => node.current?.focus()
  }, [viewer])
  if (!open) return null
  return (
    <section id="file" ref={node} tabIndex={-1} aria-label="File" aria-busy={busy} onKeyDown={(event) => {
      if (event.key !== "Escape") return
      event.preventDefault()
      viewer.close()
    }}>
      <button type="button" disabled={!canBack} onClick={() => void viewer.move(-1)}>Back</button>
      <button type="button" disabled={!canForward} onClick={() => void viewer.move(1)}>Forward</button>
      <button type="button" onClick={viewer.close}>Close</button>
      {problem && <p role="alert">{problem}</p>}
      {shown && <Document shown={shown} />}
    </section>
  )
}

function Document({ shown: { item, title, label, views, groups, preview, reveal } }: { shown: Shown }) {
  const app = useApp(), { viewer } = app, { path = "", agent } = item
  return (
    <>
      <h2>{title}</h2>
      <p><small>{[agent, label, preview.status].filter(Boolean).join(" · ")}</small></p>
      {views.map(({ mode, label }) => <button key={mode} type="button" aria-pressed={mode === item.mode} onClick={() => void viewer.show(mode)}>{label}</button>)}
      {reveal && <button type="button" onClick={() => void viewer.reveal(false)}>Show in folder</button>}
      {groups.map(({ author, files, notice }) => (
        <ul key={author} aria-label={"Changes of " + author}>
          {notice && <li>{notice}</li>}
          {Object.entries(files ?? {}).map(([file, change]) => (
            <li key={file}><button type="button" className="link" aria-current={file === path && author === agent} onClick={() => void viewer.show("diff", { path: file, agent: author })}>{change} {visibleText(file)}</button></li>
          ))}
        </ul>
      ))}
      <LinkContext value={(href) => app.follow(href, { path, agent })}><Content path={path} preview={preview} /></LinkContext>
    </>
  )
}

function Content({ path, preview }: { path: string; preview: Preview }): ReactNode {
  switch (preview.kind) {
    case "notice": return <p>{preview.text}</p>
    case "diff": return <Diff hunks={preview.hunks} fresh={preview.fresh} />
    case "source": return <Source path={path} lines={preview.lines} />
    case "markdown": return <Formatted text={preview.text} />
    case "html": return <iframe title={preview.title || path} sandbox="" srcDoc={preview.page} />
    case "image": return <img src={preview.url} alt={preview.title || path} />
    case "table": return <table><thead><tr>{preview.head.map((text, i) => <th key={i}>{text}</th>)}</tr></thead>
      <tbody>{preview.rows.map((row, i) => <tr key={i}>{row.map(({ text }, n) => <td key={n}>{text}</td>)}</tr>)}</tbody></table>
    case "document": return preview.paragraphs.map((text, i) => <p key={i}>{text}</p>)
    case "archive": return <ul>{preview.entries.map(({ path, size }, i) => <li key={i}>{path} <small>{size}</small></li>)}</ul>
    case "binary": return <p>{preview.type} {preview.notice}</p>
    default: return <p>This window has no view for this file yet.</p>
  }
}

function Formatted({ text }: { text: string }) {
  const tree = useMemo(() => {
    const tree = new Tree(text)
    tree.format()
    return tree
  }, [text])
  return <Markdown tree={tree} />
}

function Source({ path, lines }: { path: string; lines: readonly string[] }) {
  const colored = useMemo(() => {
    let state = fileSyntax(path, lines[0] ?? "")
    return lines.map((text): Line => {
      const next = colorLine(visibleText(text), state)
      state = next.state
      return next.line
    })
  }, [path, lines])
  return <pre><Code lines={colored} /></pre>
}
