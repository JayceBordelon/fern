import {test} from "node:test"
import assert from "node:assert/strict"
import {affects, historyFor, initialMode} from "../ui/viewer.history.js"
import {viewerLink} from "../ui/markdown.js"

test("Default to a rendered result unless the request selects source, lines or a diff", () => {
  for (const ext of ["MD","markdown","html","htm","png","jpeg","jpg","gif","webp","svg"]) {
    assert.equal(initialMode({path:"a." + ext}), "render")
  }
  assert.equal(initialMode({path:"a.md", line:6}), "file")
  assert.equal(initialMode({path:"a.svg", view:"file"}), "file")
  assert.equal(initialMode({path:"a.rs", view:"render"}), "file")
  assert.equal(initialMode({agent:"w2"}), "diff")
  assert.equal(initialMode({path:"a.md", view:"diff"}), "diff")
})

test("Markdown links resolve relative to their document and preserve line ranges", () => {
  assert.deepEqual(viewerLink("src/a.ts:17:2"), {path:"src/a.ts", line:17})
  assert.deepEqual(viewerLink("file:///a%20b.js#L3-L5", "guide/a.md"), {path:"/a b.js", line:3, endLine:5})
  assert.deepEqual(viewerLink("../a.md:3-9", "docs/start.md"), {path:"docs/../a.md", line:3, endLine:9})
  for (const bad of ["https://example.org","file://remote/x","//example.org/x","x%00","%","a#L2-L1","javascript:run()"]) {
    assert.equal(viewerLink(bad), undefined, bad)
  }
})

test("History is bounded and restores the current run without file bytes or session keys", t => {
  const store = new Map()
  Object.defineProperty(globalThis, "localStorage", {
    configurable:true, value:{getItem:key => store.get(key), setItem:(key, value) => store.set(key, value)}
  })
  t.after(() => { delete globalThis.localStorage })
  const history = historyFor("first")
  for (const n of Array.from({length:25}, (_, i) => i)) {
    history.push({path:n + ".rs", key:54321, text:"private", data:"private", agent:"w1"})
  }
  assert.equal(history.state.entries.length, 20)
  assert.equal(history.state.entries[0].path, "5.rs")
  history.state.index -= 3
  history.push({path:"new.js", view:"diff", agent:"w2"})
  assert.equal(history.state.entries.length, 18)
  Object.assign(history.current(), {path:"changed.js", line:3, endLine:7, top:190, left:26})
  history.state.open = history.state.wide = true
  history.save()
  assert.doesNotMatch([...store.values()].join(""), /private|54321/)
  const reopened = historyFor("first")
  assert.equal(reopened.current().request.path, "new.js")
  assert.equal(reopened.current().path, "changed.js")
  assert.equal(reopened.current().agent, "w2")
  assert.equal(reopened.current().endLine, 7)
  assert.equal(reopened.current().top, 190)
  assert.ok(reopened.state.open && reopened.state.wide)
  assert.equal(historyFor("second").current(), undefined)
  assert.equal(historyFor(null).state.open, false)
})

test("Live edits refresh only the selected worktree and file or its visible list", () => {
  const history = historyFor(null)
  const file = {agent_id:"w7", path:"main.rs"}
  history.push({path:"main.rs", agent:"w1"})
  assert.equal(affects(history.current(), file), false)
  history.push({path:"main.rs", agent:"w7"})
  assert.equal(affects(history.current(), file), true)
  assert.equal(affects(history.current(), {...file, path:"other.rs"}), false)
  history.push({view:"diff", agent:"w7"})
  assert.equal(affects(history.current(), {...file, path:"other.rs"}), true)
  assert.equal(affects(history.current(), {...file, agent_id:"w1"}), false)
  history.push({})
  assert.equal(affects(history.current(), file), true)
})

test("Blank context without its leading space keeps both Git line numbers", async () => {
  const {parseDiff} = await import("../ui/diff.js")
  const [hunk] = parseDiff("@@ -1,3 +1,3 @@\n a\n\n-old\n+new\n")
  assert.deepEqual(hunk.rows.slice(-2).map(row => row.before || row.after), [3,3])
})
