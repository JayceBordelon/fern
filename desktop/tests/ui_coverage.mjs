// Runs every interface test alone and records which lines, functions and blocks it reaches,
// in Node and, with the patched tests/chromium.mjs, in the page.
// usage: node ui_coverage.mjs DESKTOP_DIR OUT.json [jobs] [file filter]
import {execFile} from "node:child_process"
import {mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from "node:fs"
import {tmpdir} from "node:os"
import {basename,join,resolve} from "node:path"
import {fileURLToPath} from "node:url"

const [dir,out,jobs = "4",filter = ""] = process.argv.slice(2)
const root = resolve(dir), ui = join(root,"ui")+"/"
const run = (args,env = {}) => new Promise(done => execFile(process.execPath,args,
  {cwd:root,env:{...process.env,...env},maxBuffer:1<<28},(error,stdout,stderr) => done({ok:!error,stdout,stderr})))
const sources = {}
const source = file => sources[file] ??= readFileSync(file,"utf8")

// Paints ranges in V8 order, outer first, so an inner count wins.
export function reach(folder) {
  const files = {}
  for (const name of readdirSync(folder)) {
    let report
    try {report = JSON.parse(readFileSync(join(folder,name),"utf8"))} catch {continue}
    for (const {url,functions} of report.result) {
      if (!url.startsWith("file:")) continue
      const file = fileURLToPath(url.split(/[?#]/)[0])
      if (!file.startsWith(ui) || file.includes("/vendor/") || !file.endsWith(".js")) continue
      const paint = new Uint8Array(source(file).length)
      const entry = files[file.slice(ui.length)] ??= {paint:new Uint8Array(paint.length),functions:new Map(),blocks:new Map()}
      for (const f of functions) f.ranges.forEach(r => paint.fill(r.count > 0 ? 1 : 0,r.startOffset,r.endOffset))
      for (const f of functions) f.ranges.forEach((r,i) => {
        const key = r.startOffset+"-"+r.endOffset, table = i ? entry.blocks : entry.functions
        if (i || f.functionName) table.set(key,(table.get(key) ?? false) || r.count > 0)
      })
      paint.forEach((hit,i) => {if (hit) entry.paint[i] = 1})
    }
  }
  const result = {}
  for (const [file,{paint,functions,blocks}] of Object.entries(files)) {
    const lines = []
    let at = 0
    source(ui+file).split("\n").forEach((text,i) => {
      const from = at+text.length-text.trimStart().length, to = at+text.trimEnd().length
      if (/[\w$]/.test(text) && !/^\s*(\/\/|\*)/.test(text) && paint.subarray(from,to).some(Boolean)) lines.push(i+1)
      at += text.length+1
    })
    const hit = table => [...table].filter(([,on]) => on).map(([key]) => key)
    result[file] = {lines,functions:hit(functions),blocks:hit(blocks),allBlocks:[...blocks.keys()],allFunctions:[...functions.keys()]}
  }
  return result
}

const work = []
for (const file of readdirSync(join(root,"tests")).filter(f => f.endsWith(".test.mjs") && f.includes(filter))) {
  const listed = await run(["--test-reporter=junit","tests/"+file])
  const names = [...listed.stdout.matchAll(/^\t+<testcase name="([^"]*)" time="([^"]*)"/gm)].map(m => [m[1]
    .replaceAll("&quot;",'"').replaceAll("&apos;","'").replaceAll("&lt;","<").replaceAll("&gt;",">").replaceAll("&amp;","&"),+m[2]])
  for (const [name,time] of names) work.push({file,name,time})
}
const tests = {}
await Promise.all(Array.from({length:+jobs},async () => {
  for (let job; job = work.shift();) {
    const folder = mkdtempSync(join(tmpdir(),"v8-"))
    const pattern = "(^| )"+job.name.replace(/[.*+?^${}()|[\]\\\/]/g,"\\$&")+"$"
    const {ok} = await run(["--test-name-pattern",pattern,"tests/"+job.file],{NODE_V8_COVERAGE:folder})
    tests[basename(job.file,".test.mjs")+" | "+job.name] = {ok,time:job.time,files:reach(folder)}
    rmSync(folder,{recursive:true,force:true})
  }
}))
const total = {}
for (const file of readdirSync(ui).filter(f => f.endsWith(".js")))
  total[file] = source(ui+file).split("\n").filter(t => /[\w$]/.test(t) && !/^\s*(\/\/|\*)/.test(t)).length
writeFileSync(out,JSON.stringify({total,tests}))
console.log(Object.keys(tests).length,"tests,",Object.values(tests).filter(t => !t.ok).length,"failed")
