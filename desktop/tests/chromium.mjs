import {spawn} from "node:child_process"
import {accessSync,constants,existsSync,mkdirSync,mkdtempSync,readdirSync,rmSync,writeFileSync} from "node:fs"
import {pathToFileURL} from "node:url"
import {homedir,tmpdir} from "node:os"
import {delimiter,join} from "node:path"

// Runs the code of every page this many times slower, to find tests that need a fast machine.
// It leaves Node and the browser itself alone. On a Mac, `taskpolicy -b npm test` slows those too.
const slowness = process.env.HELDOUT_TEST_THROTTLE

// These end a test that hangs, so no test may come near them on a machine eight times slower than a
// laptop: one test, and one wait for the page, in milliseconds.
export const limits = {test:240000,wait:60000}

export function findChromium(){
  if(process.env.CHROME_BIN)return process.env.CHROME_BIN
  const cache=process.platform==="darwin"?join(homedir(),"Library/Caches"):process.env.XDG_CACHE_HOME||join(homedir(),".cache")
  const browsers=process.env.PLAYWRIGHT_BROWSERS_PATH||join(cache,"ms-playwright")
  const paths=[]
  if(existsSync(browsers)){
    const versions=readdirSync(browsers).filter(d=>/^chromium(_headless_shell)?-\d+$/.test(d)).sort().reverse()
    for(const version of versions){
      const root=join(browsers,version)
      for(const dir of readdirSync(root)){
        if(!dir.startsWith("chrome"))continue
        for(const bin of ["chrome-headless-shell","headless_shell","chrome","Chromium.app/Contents/MacOS/Chromium",
          "Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"])paths.push(join(root,dir,bin))
      }
    }
  }
  paths.push("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome","/Applications/Chromium.app/Contents/MacOS/Chromium")
  for(const dir of process.env.PATH.split(delimiter)){
    for(const bin of ["chromium","chromium-browser","google-chrome","chrome-headless-shell"])paths.push(join(dir,bin))
  }
  return paths.find(path=>{
    try {
      accessSync(path,constants.X_OK)
      return true
    } catch {return false}
  })
}

export const chrome = findChromium()
export const options = {skip:chrome ? false : "Set CHROME_BIN to run Chromium",timeout:limits.test}

// Use the browser's private pipe so tests can wait for real frames and capture
// the exact viewport without exposing a debugging port.
export async function browser(t, chrome, html, width, height, reduce) {
  const root = mkdtempSync(join(tmpdir(),"heldout-code-"))
  const page = join(root,"layout.html")
  writeFileSync(page,html)
  const child = spawn(chrome,[
    "--headless","--disable-background-networking","--disable-sync","--no-first-run","--use-mock-keychain",
    "--allow-file-access-from-files","--user-data-dir="+join(root,"profile"),"--disable-extensions",
    "--remote-debugging-pipe","about:blank"
  ],{detached:true,stdio:["ignore","ignore","ignore","pipe","pipe"],env:{...process.env,HOME:root,HELDOUT_HOME:join(root,"heldout")}})
  const closed = new Promise(resolve=>child.once("exit",resolve))
  t.after(async()=>{
    child.kill()
    await closed
    // Chrome helpers can still write into the profile when the browser has exited, and rmSync does not
    // look again for a new file. They are in the group that the browser leads.
    try {
      for (process.kill(-child.pid,"SIGKILL");;await new Promise(resolve=>setTimeout(resolve,10))) process.kill(-child.pid,0)
    } catch {}
    rmSync(root,{force:true,recursive:true})
  })
  let id = 0, sessionId, buffer = ""
  const requests = new Map()
  child.stdio[4].setEncoding("utf8").on("data",chunk=>{
    buffer += chunk
    const frames = buffer.split("\0")
    buffer = frames.pop()
    for (const frame of frames) {
      const message = JSON.parse(frame)
      requests.get(message.id)?.(message)
      requests.delete(message.id)
    }
  })
  const send = (method, params) => new Promise((resolve,reject)=>{
    requests.set(++id, ({result,error})=>error ? reject(new Error(error.message)) : resolve(result))
    child.stdio[3].write(JSON.stringify({id,method,params,sessionId})+"\0")
  })
  const {targetId} = await send("Target.createTarget",{url:"about:blank"})
  const attached = await send("Target.attachToTarget",{targetId,flatten:true})
  sessionId = attached.sessionId
  await send("Emulation.setDeviceMetricsOverride",{width,height,deviceScaleFactor:1,mobile:false})
  if (slowness) await send("Emulation.setCPUThrottlingRate",{rate:Number(slowness)})
  await send("Emulation.setEmulatedMedia",{features:[{name:"prefers-reduced-motion",value:reduce?"reduce":"no-preference"}]})
  await send("Page.navigate",{url:pathToFileURL(page).href})
  const evaluate = async expression=>{
    const {result,exceptionDetails} = await send("Runtime.evaluate",{expression,awaitPromise:true,returnByValue:true})
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text)
    return result.value
  }
  await evaluate('new Promise(resolve=>document.readyState==="complete"?resolve():addEventListener("load",()=>resolve()))')
  return {
    evaluate, send,
    // Look on every frame until the condition holds, and read a value in that same frame.
    async until(condition, value = condition) {
      const [met,seen] = await evaluate(`(async()=>{
        for (const end=Date.now()+${limits.wait};;await new Promise(requestAnimationFrame)) {
          const met = !!(${condition})
          if (met || Date.now()>end) return [met,${value}]
        }
      })()`)
      if (!met) throw new Error(`Still not true after ${limits.wait} ms: ${condition}\n${value} is ${JSON.stringify(seen)}`)
      return seen
    },
    async shot(name) {
      const dir = process.env.HELDOUT_CODE_SHOTS
      if (!dir) return
      mkdirSync(dir,{recursive:true})
      await evaluate("Promise.allSettled(document.getAnimations().filter(a=>a.effect.getTiming().iterations!==Infinity).map(a=>a.finished)).then(()=>true)")
      const {data} = await send("Page.captureScreenshot",{format:"png"})
      writeFileSync(join(dir,name+".png"),Buffer.from(data,"base64"))
    }
  }
}
