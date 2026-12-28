import { useMemo } from "react"
import type { FileChange } from "../state/agents"
import "./file.css"

const kinds = { A: "Added", M: "Changed", D: "Deleted" }

// The letters that Git uses for what happened to a file.
const Kind = ({ kind }: { kind: FileChange["kind"] }) => <abbr className="mono quiet" title={kinds[kind]}>{kind}</abbr>

export function split(path: string) {
  const at = path.lastIndexOf("/")
  return { folder: path.slice(0, Math.max(0, at)), name: path.slice(at + 1) }
}

const lines = (patch: string, sign: string) => patch.split("\n").filter((line) => line[0] === sign).length

// How many lines a change adds and removes.
export function Counts({ patches }: { patches: readonly string[] }) {
  const { plus, minus } = useMemo(() => ({
    plus: patches.reduce((sum, patch) => sum + lines(patch, "+"), 0), minus: patches.reduce((sum, patch) => sum + lines(patch, "-"), 0),
  }), patches)
  return <span className="counts small quiet number">{plus > 0 && <span>+{plus}</span>}{minus > 0 && <span>−{minus}</span>}</span>
}

// A row that leads to the change of a file. The name comes first, because it tells files apart.
export function FileRow({ file, current, stop = true, onOpen }: { file: FileChange; current?: boolean; stop?: boolean; onOpen: () => void }) {
  const { folder, name } = split(file.path)
  return (
    <button type="button" className="file-row" aria-current={current || undefined} tabIndex={stop ? 0 : -1} onClick={onOpen}>
      <Kind kind={file.kind} /><span className="file-name cut">{name}</span><span className="quiet small cut">{folder}</span><Counts patches={[file.patch]} />
    </button>
  )
}
