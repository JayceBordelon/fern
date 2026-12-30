import type { Preview } from "../../lib/preview"
import { placed } from "../parts/placed"
import { Spans } from "./Source"

const words: Record<string, "added" | "removed"> = { "+": "added", "-": "removed" }

// What an agent changed, with the numbers of the lines before and after. The hunk that came last has a line at its side.
export const Changes = ({ preview: { hunks, fresh } }: { preview: Extract<Preview, { kind: "diff" }> }) => (hunks.length ? placed(hunks).map(({ item: { header, rows }, place: group }) => {
  // "@@ -1,4 +1,6 @@ function name" names the place in the file at its end.
  const [, range = header, place = ""] = /^(@@ .*? @@)\s*(.*)$/.exec(header) ?? []
  return (
    <section key={group} className="hunk mono" data-group={group} data-fresh={group === fresh || undefined} aria-label={place || range}>
      <p className="hunk-top quiet"><span>{range}</span>{place && <span>{place}</span>}</p>
      {placed(rows).map(({ item: { sign, before, after, code }, place: row }) => (
        <div key={row} className="hunk-line" data-row={row} data-line={after} data-change={words[sign]}>
          <span className="quiet" data-number={before ?? ""} /><span className="quiet" data-number={after ?? ""} />
          <span aria-hidden>{sign === "-" ? "−" : sign}</span>{words[sign] && <span className="unseen">{words[sign]}: </span>}
          <code><Spans line={code} />{"\n"}</code>
        </div>
      ))}
    </section>
  )
}) : <p className="quiet none">No changes in the text.</p>)
