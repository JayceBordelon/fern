import { hexDump, type Preview } from "../../lib/preview"

// Stands in for a file that has no view: what is known about it, and how it begins.
export const Card = ({ preview: { type, size, notice, hex } }: { preview: Extract<Preview, { kind: "binary" }> }) => (
  <div className="card">
    <p>{notice || "This file has no text."}</p>
    <p className="quiet">{[type, size].filter(Boolean).join(" · ")}</p>
    {hex && <pre className="mono quiet">{hexDump(hex, 8)}</pre>}
  </div>
)
