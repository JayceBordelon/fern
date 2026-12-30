// One headless browser for the site checks. Pages load over http so absolute paths such as /site.css resolve as they do live.
import {spawn} from "node:child_process"
import {join} from "node:path"
import {mkdtempSync, rmSync} from "node:fs"
import {tmpdir} from "node:os"
import {findChromium} from "../../desktop/tests/chromium.mjs"

export {serve} from "./serve.mjs"

// A browser on the private pipe, so nothing opens a debugging port on a shared Mac.
export async function open({width = 1280, height = 900, reduce = false, scheme = "dark", scripts = true, chrome = findChromium()} = {}) {
  const root = mkdtempSync(join(tmpdir(),"heldout-site-"))
  const child = spawn(chrome,["--headless","--disable-background-networking","--disable-sync","--no-first-run",
    "--use-mock-keychain","--user-data-dir="+join(root,"profile"),"--disable-extensions","--hide-scrollbars",
    "--remote-debugging-pipe","about:blank"],
    {stdio:["ignore","ignore","ignore","pipe","pipe"],env:{...process.env,HOME:root}})
  const closed = new Promise(resolve => child.once("exit",resolve))
  let id = 0, sessionId, buffer = ""
  const requests = new Map(), listeners = new Map()
  child.stdio[4].setEncoding("utf8").on("data",chunk => {
    buffer += chunk
    const frames = buffer.split("\0")
    buffer = frames.pop()
    for (const frame of frames) {
      const message = JSON.parse(frame)
      if (message.id) {
        requests.get(message.id)?.(message)
        requests.delete(message.id)
      } else listeners.get(message.method)?.forEach(fn => fn(message.params))
    }
  })
  const send = (method,params) => new Promise((resolve,reject) => {
    requests.set(++id,({result,error}) => error ? reject(new Error(error.message)) : resolve(result))
    child.stdio[3].write(JSON.stringify({id,method,params,sessionId})+"\0")
  })
  const {targetId} = await send("Target.createTarget",{url:"about:blank"})
  sessionId = (await send("Target.attachToTarget",{targetId,flatten:true})).sessionId
  await send("Emulation.setDeviceMetricsOverride",{width,height,deviceScaleFactor:1,mobile:false})
  await send("Emulation.setEmulatedMedia",{features:[
    {name:"prefers-reduced-motion",value:reduce ? "reduce" : "no-preference"},
    {name:"prefers-color-scheme",value:scheme}]})
  await send("Emulation.setScriptExecutionDisabled",{value:!scripts})
  const page = {
    send,
    on(method,fn) {
      listeners.set(method,[...listeners.get(method) || [],fn])
      return send(method.split(".")[0]+".enable",{}).catch(() => {})
    },
    async go(url) {
      await send("Page.navigate",{url})
      // A page without scripts calls no listener, so this asks.
      while (await page.evaluate("document.readyState") !== "complete") await wait(20)
    },
    async evaluate(expression) {
      const {result,exceptionDetails} = await send("Runtime.evaluate",{expression,awaitPromise:true,returnByValue:true})
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text)
      return result.value
    },
    async shot(format = "png",quality) {
      const {data} = await send("Page.captureScreenshot",quality == null ? {format} : {format,quality})
      return Buffer.from(data,"base64")
    },
    resize: (w,h) => send("Emulation.setDeviceMetricsOverride",{width:w,height:h,deviceScaleFactor:1,mobile:false}),
    media: features => send("Emulation.setEmulatedMedia",{features}),
    async close() {
      child.kill()
      await closed
      rmSync(root,{force:true,recursive:true,maxRetries:10,retryDelay:100})
    }
  }
  return page
}

export const wait = ms => new Promise(resolve => setTimeout(resolve,ms))
