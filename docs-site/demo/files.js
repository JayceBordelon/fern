// What the agents in the story changed, from the patches in orchid/. An agent that goes on after a
// merge or a message has another patch, such as w4-2.patch.
import patches from "fern:patches"

const all = new Map(Object.entries(patches).map(([name, text]) => [name,new Map(
  text.split(/^(?=diff --git )/m).filter(Boolean).map(part => {
    const path = part.match(/^\+\+\+ b\/(.+)$/m)?.[1] || part.match(/^--- a\/(.+)$/m)[1]
    const kind = /^new file/m.test(part) ? "A" : /^deleted file/m.test(part) ? "D" : "M"
    return [path,{kind,diff:part}]
  }))]))
const shown = new Map()

export default {
  // Files appear while an agent works, `part` of them so far.
  show(agent, part) {
    const known = shown.get(agent) || {name:agent,part:0}
    shown.set(agent,{...known,part:Math.max(known.part,part)})
  },
  next(agent) {
    const {name} = shown.get(agent), [, turn = 1] = name.split("-"), next = agent+"-"+(+turn+1)
    if (all.has(next)) shown.set(agent,{name:next,part:1})
  },
  list(author) {
    return [...shown].filter(([id]) => all.has(id) && (!author || id === author)).map(([id,{name, part}]) => {
      const files = [...all.get(name)]
      return {author:id,files:Object.fromEntries(files.slice(0,Math.ceil(files.length*part)).map(([path,{kind}]) => [path,kind]))}
    })
  },
  // One side of a patch that carries the whole file.
  read(author, path, side) {
    const file = all.get(shown.get(author)?.name)?.get(path)
    if (!file) throw new Error("This file is not part of the demo.")
    if (side === "diff") return file.diff
    const skip = side === "base" ? "+" : "-"
    return file.diff.slice(file.diff.indexOf("\n@@")+1).split("\n").filter(line => line && !line.startsWith("@@") && line[0] !== skip && line[0] !== "\\")
      .map(line => line.slice(1)).join("\n")+"\n"
  }
}
