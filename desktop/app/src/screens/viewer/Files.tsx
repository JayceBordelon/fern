import { useApp } from "../../window/app"
import { useLayoutEffect, useRef } from "react"
import { fileName } from "../../lib/files"
import { visibleText } from "../../lib/text"
import type { Shown } from "../../state/viewer"
import { count } from "../../lib/words"
import { useNames } from "../parts/hooks"
import { Button } from "../../parts/Button"

const words: Record<string, string> = { A: "Added", "?": "Added", M: "Changed", D: "Deleted" }

// The files that each agent changed. The one on screen has its counts.
export function Files({ shown: { item, groups, preview } }: { shown: Shown }) {
  const { viewer } = useApp(), nameOf = useNames(), list = useRef<HTMLDivElement>(null)
  // The list is drawn anew with every file, and stays where the reader had it.
  useLayoutEffect(() => {
    if (list.current) list.current.scrollTop = viewer.state.get().shown?.item.listTop ?? 0
  }, [viewer])
  return (
    <div className="changed mono" ref={list} role="group" aria-label="Changed files">
      {groups.map(({ author, files, notice }) => {
        const all = Object.entries(files ?? {})
        return (
          <section key={author} aria-label={nameOf(author)}>
            <p><span className="strong">{nameOf(author)}</span> {all.length > 0 && <span className="quiet">{count(all.length, "file")}</span>}</p>
            {notice && <p className="quiet">{notice}</p>}
            <ul role="list" className="branches">{all.map(([path, change]) => {
              const chosen = path === item.path && author === item.agent, name = fileName(visibleText(path)), folder = visibleText(path).slice(0, -name.length)
              return (
                <li key={path}>
                  <Button className="changed-file" aria-current={chosen || undefined} onClick={() => !chosen && void viewer.show("diff", { path, agent: author })}>
                    <span aria-hidden>{change === "?" ? "A" : change}</span><span className="unseen">{words[change] ?? "Changed"}</span>
                    <span className="changed-name">{folder && <span className="quiet">{folder}</span>}{name}</span>
                    {chosen && preview.kind === "diff" && <Counts plus={preview.plus} minus={preview.minus} />}
                  </Button>
                </li>
              )
            })}</ul>
          </section>
        )
      })}
    </div>
  )
}

const Counts = ({ plus, minus }: { plus: number; minus: number }) => (
  <span className="counts">{plus > 0 && <span data-change="added">+{plus}</span>}{minus > 0 && <span data-change="removed">−{minus}</span>}</span>
)
