import {test} from "node:test"
import assert from "node:assert/strict"
import {fakeDom} from "./fake-dom.mjs"
import {parseDiff, newestHunk, renderDiff, renderFile, createReader} from "../ui/diff.js"
import {createCode} from "../ui/code.js"
import {editPaths} from "../ui/edits.js"
import {operation} from "../ui/timeline.js"
import {setImmediate as nextTask} from "node:timers/promises"

const sample = [
  "diff --git a/main.js b/main.js", "--- a/main.js", "+++ b/main.js",
  "@@ -1,3 +1,4 @@ function example() {",
  " const value = 1", "-return old", "+// a note", "+return value", " }",
  "@@ -30 +31 @@ other", "---before", "+++after", "\\ No newline at end of file", ""
].join("\r\n")

test("Hunks retain both line numbers, header-like text, CRLF and missing newlines", () => {
  const [first, last] = parseDiff(sample)
  assert.equal(first.header, "@@ -1,3 +1,4 @@ function example() {")
  assert.deepEqual(first.rows.map(row => [row.before,row.after]),
    [[1,1],[2,undefined],[undefined,2],[undefined,3],[3,4]])
  assert.deepEqual(last.rows, [
    {sign:"-",before:30,text:"--before"},
    {sign:"+",after:31,text:"++after"},
    {sign:"\\",text:"\\ No newline at end of file"}
  ])
  assert.deepEqual(parseDiff("@@ -0,0 +1,2 @@\n+\n+  hi\n")[0].rows,
    [{sign:"+",after:1,text:""},{sign:"+",after:2,text:"  hi"}])
  assert.deepEqual(parseDiff("@@ -4 +3,0 @@\n-removed\n")[0].rows,[{sign:"-",before:4,text:"removed"}])
  assert.deepEqual(parseDiff("Binary files a and b differ"),[])
})

test("Only the changed hunk is fresh when later offsets move", () => {
  const first = parseDiff(sample)
  const next = parseDiff(sample.replace("a note","changed").replace("+31","+32"))
  assert.equal(newestHunk(first,next),next[0])
  assert.equal(newestHunk(first,parseDiff(sample)),undefined)
})

test("The diff highlights source, keeps old and new coordinates and counts edits", () => {
  fakeDom()
  const {body,plus,minus} = renderDiff("src/main.js",parseDiff(sample))
  assert.equal(plus,3)
  assert.equal(minus,2)
  const rows = body.all("source-line")
  assert.deepEqual(rows.slice(0,3).map(row=>row.getAttribute("aria-label").split(".")[0]),
    ["Unchanged","Removed","Added"])
  assert.deepEqual(rows.map(n => [n.dataset.side,n.dataset.line]),[
    ["file","1"],["base","2"],["file","2"],["file","3"],["file","4"],["base","30"],["file","31"]
  ])
  assert.equal(rows[0].find("tok-keyword").textContent,"const")
  assert.equal(rows[2].find("tok-comment").textContent,"// a note")
  assert.equal(rows[3].find("tok-keyword").textContent,"return")
  assert.equal(rows[1].find("new-number").textContent,"")
  assert.equal(rows[2].find("old-number").textContent,"")
  assert.equal(body.all("line-note").length,1)
  assert.equal(body.all("source-line").filter(row => row.tabIndex === 0).length,1)
})

test("Untrusted source stays text and the full file marks just the requested line", () => {
  fakeDom()
  const input = '<script>alert("x")</script>\nconst a = 1\n\n'
  const body = renderFile("test.js", input, 2)
  assert.equal(body.all("source-line").length,3)
  assert.equal(body.find("source-text").textContent,'<script>alert("x")</script>')
  assert.equal(body.find("at-line").find("tok-keyword").textContent,"const")
  assert.equal(body.all("at-line").length,1)
  assert.equal(body.find("at-line").find("new-number").textContent,"2")
  assert.equal(body.find("source-line").dataset.side,undefined)
})

test("A late preview cannot replace another worker's file or an explicit notice", async () => {
  const {Node} = fakeDom()
  Node.prototype.scrollTo = () => {}
  let resolve
  const pending = new Promise(done => {resolve = done})
  const reader = createReader(async (_, {author}) => {
    if (author === "w1") return pending
    if (author === "w2") return sample
    throw new Error("Binary file.")
  })
  const first = reader.show({author:"w1",path:"a.js"})
  await reader.show({author:"w2",path:"b.js"})
  resolve("late")
  await first
  assert.equal(reader.node.find("source-path").textContent,"b.js")
  assert.equal(reader.node.all("source-hunk").length,2)
  await reader.show({author:"lead",path:"image.png"})
  assert.match(reader.node.find("code-notice").textContent,/Binary file/)
  assert.equal(reader.node.all("source-hunk").length,0)
})

test("Edit, Write, apply_patch, Antigravity and multi-file changes share the Git reader", () => {
  for (const text of ["Edit","Write","apply_patch","write_to_file","replace_file_content","multi_replace_file_content"]) {
    assert.deepEqual(editPaths(operation({text,target:"src/main.rs"})),["src/main.rs"])
  }
  assert.deepEqual(editPaths(operation({kind:"fileChange",target:"a.rs"}),[
    ["Added","b.rs\nc.rs"],["Updated","a.rs"],["Moved","d.rs → e.rs"]
  ]),["a.rs","b.rs","c.rs","d.rs","e.rs"])
  assert.deepEqual(editPaths(operation({text:"Read",target:"a.rs"})),[])
  assert.deepEqual(editPaths(operation({text:"Edit",target:"./src/main.rs"})),["src/main.rs"])
})

test("Only the active run and filter refresh, and duplicate file events coalesce", async t => {
  t.mock.timers.enable({apis:["setTimeout"]})
  const {node, Node} = fakeDom()
  Node.prototype.scrollTo = () => {}
  const calls = [], rows = [
    {author:"w10", files:{"ten.rs":"M"}},
    {author:"w2", files:{"main.js":"M"}},
    {author:"lead", files:{"lead.txt":"?"}}
  ]
  let patch = sample
  const view = createCode(async (name, args) => {
    calls.push([name,args])
    return name === "code_files" ? rows.filter(r => !args.author || r.author === args.author) : patch
  }, {close(){}}, () => "", id => id)
  const event = {run_id:"run", agent_id:"w2", seq:3, path:"main.js"}
  view.reset("run")
  view.file(event,false)
  assert.equal(calls.length,0)
  view.worker("w2")
  await nextTask()
  assert.equal(node("code").all("code-file").length,1)
  assert.deepEqual(calls[1],["code_preview",{author:"w2",path:"main.js",side:"diff",run:"run"}])
  assert.equal(node("code").find("fresh"),undefined)
  view.file(event,true)
  view.file({...event,seq:4,run_id:"other"},true)
  view.file({...event,seq:5,agent_id:"w10"},true)
  t.mock.timers.tick(200)
  assert.equal(calls.length,2)
  patch = sample.replace("a note","a change")
  view.file({...event,seq:6},true)
  view.file({...event,seq:7},true)
  t.mock.timers.tick(120)
  await nextTask()
  assert.equal(calls.length,4)
  assert.equal(calls[2][1].author,"w2")
  assert.equal(node("code").all("fresh").length,1)
  t.mock.timers.tick(1900)
  assert.equal(node("code").all("fresh").length,0)
  await node("code").find("all-files").onclick()
  assert.deepEqual(node("code").all("file-author").map(n=>n.textContent),["Orchestrator","w2","w10"])
  view.worker("lead")
  await nextTask()
  assert.equal(node("code").find("files-count").textContent,"Orchestrator · 1 file")
  assert.deepEqual(calls.at(-1),["code_preview",{author:"lead",path:"lead.txt",side:"diff",run:"run"}])
  rows.pop()
  await node("code-view").onclick()
  assert.equal(node("code").find("code-notice").textContent,"No file changes from Orchestrator.")
  node("agents-view").onclick()
  view.file({...event,seq:8},true)
  view.reset("")
  assert.ok(node("code").hidden && node("run-views").hidden)
  assert.equal(node("code").all("source-line").length,0)
})

test("Writes during a slow preview queue one fresh read without starving the first", async t => {
  t.mock.timers.enable({apis:["setTimeout"]})
  const {node,Node} = fakeDom()
  Node.prototype.scrollTo = () => {}
  let finish, reads = 0
  const view = createCode(async name=>{
    if (name === "code_files") return [{author:"w2",files:{"file.js":"M"}}]
    if (++reads === 1) return new Promise(resolve=>{finish = resolve})
    return sample.replace("a note","newer")
  }, {close(){}}, ()=>"", id => id)
  view.reset("run")
  view.worker("w2")
  await nextTask()
  for (const seq of [4,5,6]) {
    view.file({seq,run_id:"run",agent_id:"w2",path:"file.js"},true)
    t.mock.timers.tick(200)
  }
  assert.equal(reads,1)
  finish(sample)
  await nextTask()
  assert.equal(node("code").find("tok-comment").textContent,"// a note")
  t.mock.timers.tick(101)
  await nextTask()
  assert.equal(reads,2)
  assert.equal(node("code").find("tok-comment").textContent,"// newer")
})
