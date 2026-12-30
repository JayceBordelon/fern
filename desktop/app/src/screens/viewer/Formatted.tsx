import { useMemo } from "react"
import { Markdown as Tree } from "../../lib/markdown"
import { Markdown } from "../../parts/Markdown"

// Finished Markdown, drawn like a reply of the Orchestrator.
export function Formatted({ text }: { text: string }) {
  const tree = useMemo(() => {
    const made = new Tree(text)
    made.format()
    return made
  }, [text])
  return <div className="reply"><Markdown tree={tree} /></div>
}
