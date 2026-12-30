// Reads the workflow that publishes a release. Nothing here starts a job or reaches GitHub.
import assert from "node:assert/strict"
import {spawnSync} from "node:child_process"
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {test} from "node:test"

const read = path => readFileSync(new URL("../../"+path,import.meta.url),"utf8")
const workflow = read(".github/workflows/ci.yml")

test("a release waits for every job that ci-ok checks",() => {
  const needs = new Map(workflow.split(/^jobs:$/m)[1].split(/^ {2}(?=[\w-]+:$)/m).slice(1).map(job =>
    [job.match(/^[\w-]+/)[0],job.match(/^ {4}needs:\s*(\[[^\]]*\]|.+)/m)?.[1].match(/[\w-]+/g) || []]))
  const before = new Set()
  const walk = job => needs.get(job).forEach(name => before.has(name) || walk(name,before.add(name)))
  walk("release")
  // repository runs only in pull requests that skip the tests, which include it.
  assert.deepEqual(needs.get("ci-ok").filter(job => !before.has(job)),["repository"])
})

test("the site, the docs, the install script and the formula name exactly the files of a release",() => {
  const targets = workflow.match(/for target in (.*); do/)[1].split(" ")
  const files = workflow.match(/sha256sum (.*) > SHA256SUMS/)[1].split(" ")
    .flatMap(file => file.includes("*") ? targets.map(target => file.replace("*",target)) : file).sort()
  assert.equal(files.length,7)
  const named = path => [...new Set(read(path).match(/(?:Heldout-Desktop|heldout)-(?:darwin|linux|arm64|x64)[\w-]*\.(?:dmg|tar\.gz)/g))].sort()
  const [app,cli] = ["Heldout-Desktop-","heldout-"].map(start => files.filter(file => file.startsWith(start)))
  assert.deepEqual(named("docs/index.md"),app)
  assert.deepEqual(named("packaging/homebrew/heldout.rb.tmpl"),cli)
  // The page writes x64.dmg over the end of the name in its links.
  assert.deepEqual(named("site/index.html"),app.filter(file => file !== "Heldout-Desktop-x64.dmg"))
  assert.match(read("site/index.html"),/replace\("arm64\.dmg","x64\.dmg"\)/)
  assert.deepEqual(named("desktop/src-tauri/src/translated.rs"),["Heldout-Desktop-arm64.dmg"])
  // The install script puts the name together.
  const script = read("site/install"), all = name => [...script.matchAll(new RegExp(name+"=(\\w+)","g"))].map(match => match[1])
  assert.match(script,/^asset="heldout-\$os-\$arch\.tar\.gz"$/m)
  const built = [...new Set(all("os"))].flatMap(os => [...new Set(all("arch"))].map(arch => `heldout-${os}-${arch}.tar.gz`))
  assert.deepEqual(built.sort(),cli)
})

// The script of one step, run with a gh that knows one release and one tag.
function step(name,{title,tag,event = "push"}) {
  const start = workflow.indexOf("      - name: "+name+"\n"), body = workflow.slice(workflow.indexOf("        run: |\n",start)+15)
  const script = body.split("\n").slice(0,body.split("\n").findIndex(line => line && !line.startsWith("          "))).map(line => line.slice(10)).join("\n")
  const dir = mkdtempSync(join(tmpdir(),"heldout-release-"))
  try {
    mkdirSync(join(dir,"dist"))
    writeFileSync(join(dir,"dist/SHA256SUMS"),"sums\n")
    writeFileSync(join(dir,"dist/notes.md"),"notes\n")
    writeFileSync(join(dir,"gh"),`#!/bin/sh
case "$1 $2" in
  "release view") [ -n "$TITLE" ] && echo "$TITLE" ;;
  "release create") echo "created $3 as $*" ;;
  "api repos/o/r/git/ref/tags/v1.0.0") [ -n "$TAG" ] ;;
  *) exit 9 ;;
esac
`,{mode:0o755})
    writeFileSync(join(dir,"cargo"),`#!/bin/sh\necho '{"packages":[{"name":"heldout","version":"1.0.0"}]}'\n`,{mode:0o755})
    const run = spawnSync("bash",["--noprofile","--norc","-e","-c",script],{cwd:dir,encoding:"utf8",env:{PATH:dir+":"+process.env.PATH,VERSION:"1.0.0",GITHUB_REPOSITORY:"o/r",
      GITHUB_SHA:"abc",GITHUB_EVENT_NAME:event,GITHUB_OUTPUT:join(dir,"output"),TITLE:title || "",TAG:tag || ""}})
    return {status:run.status,text:run.stdout+run.stderr,output:existsSync(join(dir,"output")) ? readFileSync(join(dir,"output"),"utf8") : ""}
  } finally {
    rmSync(dir,{recursive:true,force:true})
  }
}

test("a release never touches a release or a tag that is there",() => {
  const fresh = step("Release",{})
  assert.equal(fresh.status,0,fresh.text)
  assert.match(fresh.text,/created v1\.0\.0 .*--title Heldout 1\.0\.0/)
  assert.match(fresh.output,/published=true/)
  for (const [state,status,text] of [
    [{title:"Heldout 1.0.0",tag:"yes"},0,/already released/],
    [{title:"Another 1.0.0",tag:"yes"},1,/v1\.0\.0 is the release "Another 1\.0\.0"/],
    [{tag:"yes"},1,/tag v1\.0\.0 exists/],
    [{event:"workflow_dispatch"},0,/Dry run/],
  ]) {
    const run = step("Release",state)
    assert.equal(run.status,status,run.text)
    assert.match(run.text,text)
    assert.doesNotMatch(run.text,/created/)
    assert.doesNotMatch(run.output,/published/)
  }
})

test("only a release of Heldout makes its version an old one",() => {
  for (const [title,known] of [["",true],["Another 1.0.0",true],["Heldout 1.0.0",false]])
    assert.match(step("Find an unreleased version",{title}).output,new RegExp("version=1\\.0\\.0\\nnew="+known))
})
