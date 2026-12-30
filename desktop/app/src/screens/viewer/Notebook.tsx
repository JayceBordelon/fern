import { useMemo } from "react"
import { colorText } from "../../lib/highlight"
import type { CellOutput, NotebookCell } from "../../lib/preview"
import { Code } from "../../parts/Code"
import { placed } from "../parts/placed"
import { Formatted } from "./Formatted"

// The cells of a notebook with the output that was saved with them. Nothing in it runs.
export const Notebook = ({ cells }: { cells: readonly NotebookCell[] }) => placed(cells).map(({ item: cell, place }) => (
  <section key={place} className="cell" data-row={place} aria-label={cell.kind === "code" ? `Cell ${cell.count ?? "without a number"}` : "Text"}>
    {cell.kind === "markdown" ? <Formatted text={cell.text} /> : (
      <>
        <span className="cell-count mono quiet">{cell.language && `In [${cell.count ?? " "}]`}</span>
        <CellCode text={cell.text} language={cell.language} />
        {placed(cell.outputs).map(({ item, place: n }) => <Output key={n} output={item} />)}
      </>
    )}
  </section>
))

function CellCode({ text, language }: { text: string; language: string }) {
  return <pre className="cell-code mono"><Code lines={useMemo(() => colorText(text, language), [text, language])} /></pre>
}

function Output({ output }: { output: CellOutput }) {
  switch (output.kind) {
    case "text": return <pre className="cell-output mono" data-failed={output.failed || undefined}>{output.text}</pre>
    case "image": return <img className="cell-output" src={output.url} alt="Output of the cell" />
    case "live": return <p className="cell-output quiet">Interactive output. It runs only in a notebook.</p>
  }
}
