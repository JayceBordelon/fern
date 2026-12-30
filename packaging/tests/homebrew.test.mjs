// Renders the formula from a made-up SHA256SUMS. Homebrew itself is never started.
import assert from "node:assert/strict"
import {spawnSync} from "node:child_process"
import {mkdtempSync, rmSync, writeFileSync} from "node:fs"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {test} from "node:test"
import {fileURLToPath} from "node:url"

const RENDER = fileURLToPath(new URL("../homebrew/render",import.meta.url))
const TARGETS = ["darwin-arm64","darwin-x64","linux-arm64","linux-x64"]
const sum = i => String(i).repeat(64)
// The order of a release: sorted programs, then the desktop files.
const SUMS = [...TARGETS.map((target,i) => `${sum(i+1)}  heldout-${target}.tar.gz`),`${sum(9)}  Heldout-Desktop-arm64.dmg`]

function render(t,lines) {
  const dir = mkdtempSync(join(tmpdir(),"heldout-formula-"))
  t.after(() => rmSync(dir,{recursive:true}))
  writeFileSync(join(dir,"SHA256SUMS"),lines.join("\n")+"\n")
  return spawnSync(RENDER,["1.2.3",join(dir,"SHA256SUMS")],{encoding:"utf8"})
}

test("every computer gets its own program with the checksum of the release",t => {
  const {status,stdout,stderr} = render(t,SUMS)
  assert.equal(status,0,stderr)
  const found = {}
  let system, chip, url
  for (const line of stdout.split("\n")) {
    system = line.match(/^ {2}on_(macos|linux) do/)?.[1] || system
    chip = line.match(/^ {4}on_(arm|intel) do/)?.[1] || chip
    url = line.match(/^ {6}url "(.*)"/)?.[1] || url
    const sha = line.match(/^ {6}sha256 "(.*)"/)?.[1]
    if (sha) found[system+" "+chip] = [url,sha]
  }
  const file = target => `https://github.com/JayceBordelon/heldout/releases/download/v1.2.3/heldout-${target}.tar.gz`
  assert.deepEqual(found,{
    "macos arm":[file("darwin-arm64"),sum(1)],
    "macos intel":[file("darwin-x64"),sum(2)],
    "linux arm":[file("linux-arm64"),sum(3)],
    "linux intel":[file("linux-x64"),sum(4)],
  })
  assert(!stdout.includes("{{"),"a placeholder is left")
})

test("no formula is written when a checksum is missing",t => {
  for (const [i,target] of TARGETS.entries()) {
    const {status,stdout,stderr} = render(t,SUMS.toSpliced(i,1))
    assert.deepEqual([status,stdout,stderr],[1,"",`render: no checksum for heldout-${target}.tar.gz\n`],target)
  }
})
