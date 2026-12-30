// Draws a reply. An element renders again only when its node has changed, so text that streams in touches the open
// end and nothing above it. React sets every text as text.
import { createContext, memo, useContext, useEffect, useRef, useState, type ReactNode } from "react"
import { Node, type Child, type Markdown as Tree } from "../lib/markdown"
import { Code } from "./Code"

// Opens the target of a link. Nothing in a reply navigates by itself.
export const LinkContext = createContext<(href: string) => void>(() => {})

export const Markdown = ({ tree: { root } }: { tree: Tree }) => <>{draw(root.children)}</>

const draw = (children: readonly Child[]) => children.map((child, i) =>
  child instanceof Node ? <Element key={i} node={child} stamp={child.stamp} /> : typeof child === "string" ? child : <Code key={i} lines={[child]} />)

const Element = memo(function Element({ node }: { node: Node; stamp: number }) {
  if (node.equation) return <Formula source={node.equation}><Plain node={node} /></Formula>
  return <Plain node={node} />
})

function Plain({ node }: { node: Node }) {
  const { tag, children } = node, follow = useContext(LinkContext)
  switch (tag) {
    case "root": return <>{draw(children)}</>
    case "hr": case "br": { const Tag = tag; return <Tag /> }
    case "codeblock": return <pre data-language={node.language}><Code lines={children.filter((child) => Array.isArray(child))} /></pre>
    // Without a `tabIndex`, Tab does not lead there in WebKit.
    case "link": return <button type="button" className="link" title={node.title} tabIndex={0} onClick={() => follow(node.href ?? "")}>{draw(children)}</button>
    case "check": return <input type="checkbox" aria-label="Task" checked={!!node.checked} disabled />
    case "table": return <div className="table" role="region" aria-label="Table" tabIndex={0}><table>{draw(children)}</table></div>
    case "th": case "td": { const Tag = tag; return <Tag style={{ textAlign: node.align }}>{draw(children)}</Tag> }
    case "ol": return <ol start={node.start}>{draw(children)}</ol>
    default: { const Tag = tag; return <Tag>{draw(children)}</Tag> }
  }
}

// The source stays if the notation cannot be drawn.
function Formula({ source, children }: { source: string; children: ReactNode }) {
  const host = useRef<HTMLDivElement>(null), [drawn, setDrawn] = useState(false)
  useEffect(() => {
    let gone = false
    const load = async () => {
      const [{ default: temml }] = await Promise.all([import("temml"), import("temml/dist/Temml-Local.css")])
      if (gone || !host.current) return
      temml.render(source, host.current, { displayMode: true, trust: false, throwOnError: true, maxExpand: 250, maxSize: [20, 20] })
      setDrawn(true)
    }
    load().catch(() => {})
    return () => {
      gone = true
    }
  }, [source])
  return <>{!drawn && children}<div ref={host} hidden={!drawn} /></>
}
