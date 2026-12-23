import {test} from "node:test"
import assert from "node:assert/strict"
import {affects, historyFor, initialMode} from "../ui/viewer.history.js"
import {viewerLink} from "../ui/markdown.js"
import {parseTable} from "../ui/viewer.previews.js"
import {bytes, describe, pictured, rendered} from "../ui/viewer.types.js"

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
  // The app ended while it showed this file, so the next start only keeps it in the history.
  reopened.state.reading = true
  reopened.save()
  const safe = historyFor("first")
  assert.deepEqual([safe.state.open, safe.current().path], [false, "changed.js"])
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

test("Every kind of file opens in the view that suits it", () => {
  for (const path of ["a.PDF","b.mp4","c.mp3","d.woff2","e.zip","f.tar.gz","g.docx","h.heic"]) {
    assert.ok(pictured(path), path)
    assert.equal(initialMode({path, view:"file", line:3}), "render")
  }
  for (const path of ["a.csv","b.ipynb","c.json"]) {
    assert.ok(rendered(path), path)
    assert.equal(initialMode({path}), "render")
    assert.equal(initialMode({path, line:3}), "file")
  }
  for (const path of ["Makefile","a.log.gz","b.sqlite","noextension",".zshrc"]) assert.equal(initialMode({path}), "file", path)
  assert.deepEqual([1, 999, 1500, 37e6].map(bytes), ["1 byte","999 bytes","1.5 KB","37 MB"])
})

test("Names and first lines give a file its language", () => {
  for (const [path, text, name] of [["src/Dockerfile.dev","","Dockerfile"],["GNUmakefile","","Makefile"],["Gemfile","","Ruby"],["bin/run","#!/usr/bin/env -S python3 -u\n","Python"],
    ["bin/go","#!/bin/zsh -e","Shell"],["tool","#!/usr/bin/env node","JavaScript"],["server.log.gz","","Log"],[".gitignore","","Patterns"],["notes","plain","Text"],["a.weird","","WEIRD"]]) {
    assert.equal(describe(path, text), name, path)
  }
})

test("Tables keep quoted cells, find their separator and stop at the row limit", () => {
  assert.deepEqual(parseTable('a,"b, c"\r\n"x ""y""\nz",2\n').rows, [["a","b, c"],['x "y"\nz',"2"]])
  assert.deepEqual(parseTable("a;b\n1;2,5").rows, [["a","b"],["1","2,5"]])
  assert.deepEqual(parseTable("a,b\tc", true).rows, [["a,b","c"]])
  assert.deepEqual(parseTable('open,"never closed\nnext').rows, [["open","never closed\nnext"]])
  const long = parseTable("a,b\n".repeat(50_000))
  assert.deepEqual([long.rows.length, long.total], [2000, 50_000])
  assert.equal(parseTable("").rows.length, 0)
})
