// Checks the built site. Run `bun run --cwd docs-site build` first, then `node --test docs-site/tests/*.test.mjs`.
import assert from "node:assert/strict"
import {existsSync, readFileSync, readdirSync} from "node:fs"
import {join} from "node:path"
import {after, before, test} from "node:test"
import {fileURLToPath} from "node:url"
import {open, serve} from "../scripts/browser.mjs"

const REPO = fileURLToPath(new URL("../../",import.meta.url)), SITE = join(REPO,"site")
const HOME = "https://fern-agent.com", GITHUB = "https://github.com/JayceBordelon/fern"
const LATEST = GITHUB+"/releases/latest", FILES = LATEST+"/download/Fern-Desktop-"
const INSTALL = ["# Fern\n","Fern-Desktop-linux-x64.tar.gz","Fern-Desktop-arm64.dmg","Fern-Desktop-x64.dmg","SHA256SUMS"]
const MARKDOWN = "text/markdown, text/html, */*"
const PAGES = ["/","/missing","/docs/","/docs/multi-model/"]

let site
before(async () => {
  assert(existsSync(join(SITE,"llms.txt")),"build the docs first")
  site = await serve(SITE)
})
after(() => site?.close())

test("every route answers people and agents as expected",async () => {
  // Path, Accept header, status, then the content type and what the text holds, or where a redirect goes.
  const routes = [
    ["/","text/html",200,"text/html",['<a class="skip" href="/llms.txt"','type="text/markdown" href="/index.md"','<a href="/privacy"','<a href="/terms"','class="button primary" href="'+FILES+'arm64.dmg"']],
    ["/",MARKDOWN,307,"/index.md"],
    ["/index.md","*/*",200,"text/markdown",INSTALL],
    ["/llms.txt","*/*",200,"text/plain",INSTALL],
    ["/robots.txt","*/*",200,"text/plain",["Allow: /",HOME+"/llms.txt"]],
    ["/sitemap.xml","*/*",200,"application/xml",[HOME+"/"]],
    ["/docs/sitemap-index.xml","*/*",200,"application/xml",[HOME+"/docs/"]],
    ["/og.png","*/*",200,"image/png",[]],
    ["/install","*/*",200,"text/plain",["#!/bin/sh\n",HOME+"/llms.txt"]],
    ["/download","text/html",307,LATEST],
    ["/download.html","text/html",308,"/download"],
    ["/docs","text/html",200,"text/html",['type="text/markdown" href="/docs/index.md"',HOME+"/og.png"]],
    ["/docs",MARKDOWN,307,"/docs/index.md"],
    ["/docs/config/","text/html",200,"text/html",['type="text/markdown" href="/docs/config.md"']],
    ["/docs/config/",MARKDOWN,307,"/docs/config.md"],
    ["/docs/config.md","*/*",200,"text/markdown",["# Configuration\n"]],
    ["/privacy","text/html",200,"text/html",['rel="canonical" href="'+HOME+'/privacy"','type="text/markdown" href="/privacy.md"','href="mailto:']],
    ["/privacy",MARKDOWN,307,"/privacy.md"],
    ["/privacy.md","*/*",200,"text/markdown",["# Privacy\n","Last changed: "]],
    ["/docs/privacy/","text/html",307,"/privacy"],
    ["/terms","text/html",200,"text/html",['rel="canonical" href="'+HOME+'/terms"','href="/privacy"']],
    ["/terms.md","*/*",200,"text/markdown",["# Terms\n",GITHUB+"/blob/main/LICENSE",HOME+"/privacy.md"]],
    ["/docs/architecture/",MARKDOWN,200,"text/html",[]],
    ["/missing","text/html",404,"text/html",['<a class="button primary" href="/"']],
  ]
  for (const [path,accept,status,answer,holds] of routes) {
    const response = await fetch(site.origin+path,{headers:{accept},redirect:"manual"})
    const name = path+" for "+accept
    assert.equal(response.status,status,name)
    if (!holds) {
      assert.equal(response.headers.get("location"),answer,name)
      continue
    }
    assert(response.headers.get("content-type").startsWith(answer),name)
    assert.equal(response.headers.get("x-content-type-options"),"nosniff",name)
    const text = await response.text()
    for (const part of holds) assert(text.includes(part),name+" lacks "+part)
  }
})

test("a page that agents get as Markdown tells caches to keep the two apart",async () => {
  // One path for each rule in site/vercel.json.
  for (const path of ["/","/privacy","/docs","/docs/config/"]) {
    const [page,copy] = await Promise.all(["text/html",MARKDOWN].map(accept => fetch(site.origin+path,{headers:{accept},redirect:"manual"})))
    assert.deepEqual([page.status,page.headers.get("vary"),copy.status],[200,"Accept",307],path)
  }
})

test("every link leads to a page and a heading that exist",async () => {
  const slug = text => text.toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu,"").trim().replace(/\s/g,"-")
  const anchors = text => new Set([...text.matchAll(/ id="([^"]+)"/g)].map(m => m[1])
    .concat([...text.matchAll(/^#+ (.+)$/gm)].map(m => slug(m[1]))))
  const answers = new Map()
  // A link into the repository is checked against this checkout, so nothing leaves this computer.
  const answer = url => answers.get(url) || answers.set(url,url.startsWith(GITHUB+"/blob/main/")
    ? (async () => {
        const file = join(REPO,url.slice((GITHUB+"/blob/main/").length))
        return existsSync(file) && anchors(file.endsWith(".md") ? readFileSync(file,"utf8") : "")
      })()
    : fetch(site.origin+url,{redirect:"manual"}).then(async r => r.status < 400 && anchors(await r.text()))).get(url)
  const pages = readdirSync(SITE,{recursive:true}).filter(name => /\.(html|md|txt)$/.test(name) && !/pagefind|node_modules/.test(name))
  const broken = []
  for (const page of pages) {
    const text = readFileSync(join(SITE,page),"utf8")
    const links = page.endsWith(".html")
      ? text.replace(/<script[\s\S]*?<\/script>/g,"").matchAll(/\s(?:(?:href|src)="(?=[/#]|https:)|content="(?=https:))([^"]*)"/g)
      : text.matchAll(/\]\(([^)\s]+)\)/g)
    for (const [,link] of links) {
      const url = new URL(link.replaceAll("&amp;","&"),HOME+"/"+page.replace(/(^|\/)index\.html$|\.html$/,"$1"))
      const local = url.origin === HOME, target = local ? url.pathname : url.origin+url.pathname
      if (!local && !target.startsWith(GITHUB+"/blob/main/")) continue
      const found = await answer(target), hash = decodeURIComponent(url.hash.slice(1))
      if (!found || hash && !hash.startsWith("_") && !found.has(hash)) broken.push(page+" -> "+link)
    }
  }
  assert(pages.length > 5)
  assert.deepEqual(broken,[])
})

test("a download gives every system its own file, then a prompt for the visitor's agent",async () => {
  const page = await open(), mac = "(Macintosh; Intel Mac OS X 10_15_7)", left = []
  try {
    await page.on("Network.requestWillBeSent",({request:{url}}) => /^https?:/.test(url) && !url.startsWith(site.origin) && left.push(url))
    // The clicks count, but nothing downloads and this computer's clipboard stays as it is.
    await page.send("Page.enable")
    await page.send("Page.addScriptToEvaluateOnNewDocument",{source:`
      addEventListener("click",event => event.preventDefault())
      Object.defineProperty(navigator,"clipboard",{value:{writeText:async text => { window.copied = text }}})`})
    // Only a file leaves something to install. The list of files opens in the same tab.
    // Only Chromium names the processor, the last value. Every Mac says Intel in its user agent.
    for (const [system,userAgent,maxTouchPoints,file,architecture] of [
      ["Linux x64","(X11; Linux x86_64)",0,"linux-x64.tar.gz"],
      ["Linux arm64","(X11; Linux aarch64)",0],
      ["Windows","(Windows NT 10.0; Win64; x64)",0],
      ["iPhone","(iPhone; CPU iPhone OS 18_7 like Mac OS X)",5],
      ["iPad",mac,5],
      ["Android","(Linux; Android 10; K)",5],
      ["macOS",mac,0,"arm64.dmg"],
      ["Apple silicon",mac,0,"arm64.dmg","arm"],
      ["Intel Mac",mac,0,"x64.dmg","x86"]
    ]) {
      await page.send("Emulation.setUserAgentOverride",{userAgent:"Mozilla/5.0 "+userAgent,
        ...architecture && {userAgentMetadata:{platform:"macOS",platformVersion:"26.0.0",architecture,model:"",mobile:false}}})
      await page.send("Emulation.setTouchEmulationEnabled",{enabled:maxTouchPoints > 0,maxTouchPoints:maxTouchPoints || 1})
      await page.go(site.origin+"/")
      // The page asked first, so its answer is in when this one is.
      const seen = await page.evaluate(`navigator.userAgentData.getHighEntropyValues([]).then(() => [...document.querySelectorAll(".primary, nav a:first-child")].map(link => {
        const panel = document.querySelector(".finish"), before = panel.checkVisibility()
        link.click()
        const after = panel.checkVisibility()
        panel.hidden = true
        return [link.href,before,after]
      }))`)
      const each = [file ? FILES+file : LATEST,false,!!file]
      assert.deepEqual(seen,[each,each],system)
    }
    let prompt
    for (const [width,height] of [[1440,900],[390,844],[800,470]]) {
      await page.resize(width,height)
      await page.go(site.origin+"/")
      const {shown, copied, ...rest} = await page.evaluate(`(async () => {
        const [button, panel, copy, close, status, title] = [".primary",".finish",".copy",".close","[role=status]",".finish h2"].map(name => document.querySelector(name))
        const place = () => JSON.stringify(document.querySelector("h1").getBoundingClientRect()), before = place()
        button.focus()
        button.click()
        const {left, top, right, bottom} = panel.getBoundingClientRect()
        const open = {still:place() === before,fits:left >= 0 && top >= 0 && right <= innerWidth && bottom <= innerHeight,
          focus:document.activeElement === button,said:status.textContent === title.textContent}
        copy.click()
        await null
        const shown = panel.querySelector("p").innerText, done = [copy.innerText,status.textContent]
        close.focus()
        close.click()
        return {...open,shown,copied,done,closed:!panel.checkVisibility(),back:document.activeElement === button}
      })()`)
      assert.deepEqual(rest,{still:true,fits:true,focus:true,said:true,done:["Copied","Copied"],closed:true,back:true},width+"x"+height)
      assert.equal(copied,shown)
      prompt = shown
    }
    const [address] = prompt.match(/https:\/\/fern-agent\.com\/\S+/), steps = await fetch(site.origin+new URL(address).pathname)
    assert.equal(steps.status,200)
    assert.match(await steps.text(),/^### Get the app$/m)
    assert.deepEqual(left,[])
  } finally {
    await page.close()
  }
})

test("every page fits every screen, with one main heading, every control in reach and a clean console",async () => {
  const wrong = []
  await Promise.all([390,900,1440,1920].map(async width => {
    const page = await open({width})
    let path
    const note = what => wrong.push(path+" at "+width+": "+what)
    try {
      await page.on("Runtime.exceptionThrown",({exceptionDetails:e}) => note(e.exception?.description || e.text))
      await page.on("Runtime.consoleAPICalled",({type,args}) => type === "error" && note(args.map(a => a.value || a.description).join(" ")))
      // The browser reports the missing page itself.
      await page.on("Log.entryAdded",({entry}) => entry.level === "error" && entry.url !== site.origin+"/missing" && note(entry.text+" "+entry.url))
      for (path of PAGES) {
        await page.go(site.origin+path)
        const {over,headings,covered} = await page.evaluate(`({
          over:document.documentElement.scrollWidth-innerWidth,
          headings:document.querySelectorAll("h1").length,
          // The links to skip to the content have no size until they get the focus.
          covered:[...document.querySelectorAll("a[href]:not(body > a),button,select")].filter(control => {
            if (!control.checkVisibility({visibilityProperty:true})) return false
            control.scrollIntoView({block:"center",behavior:"instant"})
            const [{x,y,width,height}] = control.getClientRects()
            return !control.contains(document.elementFromPoint(x+width/2,y+height/2))
          }).map(control => control.textContent.trim())
        })`)
        if (over > 0) note(over+"px too wide")
        if (headings !== 1) note(headings+" main headings")
        if (covered.length) note("something covers "+covered.join(", "))
      }
    } finally {
      await page.close()
    }
  }))
  assert.deepEqual(wrong,[])
})

test("the site is dark on every system, and the docs turn light only when asked",async () => {
  const page = await open({scheme:"light"})
  const scheme = async path => {
    await page.go(site.origin+path)
    return page.evaluate("getComputedStyle(document.documentElement).colorScheme")
  }
  try {
    for (const path of PAGES) assert.equal(await scheme(path),"dark",path)
    const choose = value => page.evaluate(`(() => {
      const choice = document.querySelector("starlight-theme-select select")
      choice.value = "${value}"
      choice.dispatchEvent(new Event("change"))
    })()`)
    await choose("light")
    assert.equal(await scheme("/docs/config/"),"light","the choice stays")
    assert.equal(await scheme("/"),"dark")
    await scheme("/docs/")
    await choose("auto")
    assert.equal(await scheme("/docs/"),"light","as the system")
    await choose("dark")
    assert.equal(await scheme("/docs/"),"dark")
  } finally {
    await page.close()
  }
})

test("every color comes from the theme of the app",() => {
  const files = ["site/site.css","site/index.html","site/404.html","docs-site/demo/demo.css","docs-site/demo/index.html","docs-site/src/styles/heldout.css",
    ...readdirSync(join(REPO,"docs-site/src/components")).map(name => "docs-site/src/components/"+name)]
  for (const file of files) assert.doesNotMatch(readFileSync(join(REPO,file),"utf8"),/#([\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})\b|\b(rgb|hsl|hwb|lab|lch|oklab|oklch)a?\(/i,file)
})

// Runs in the page. Returns the lowest contrast of the text in an element and that of its focus ring.
const measure = `function() {
  const canvas = document.createElement("canvas").getContext("2d",{willReadFrequently:true})
  const rgba = color => {
    canvas.clearRect(0,0,1,1)
    canvas.fillStyle = color
    canvas.fillRect(0,0,1,1)
    const [r,g,b,a] = canvas.getImageData(0,0,1,1).data
    return [r,g,b,a/255]
  }
  const over = (top,under) => [0,1,2].map(i => top[i]*top[3]+under[i]*(1-top[3])).concat(1)
  const light = color => {
    const [r,g,b] = color.map(v => (v /= 255) <= .03928 ? v/12.92 : ((v+.055)/1.055)**2.4)
    return .2126*r+.7152*g+.0722*b
  }
  const ratio = (a,b) => {
    const [low,high] = [light(a),light(b)].sort((x,y) => x-y)
    return (high+.05)/(low+.05)
  }
  const ground = element => {
    const layers = []
    for (let e = element; e; e = e.parentElement) {
      const color = rgba(getComputedStyle(e).backgroundColor)
      if (color[3]) layers.push(color)
      if (color[3] === 1) break
    }
    return layers.reduceRight((under,layer) => over(layer,under))
  }
  const contrast = (element,color) => {
    const under = ground(element)
    return ratio(over(rgba(color),under),under)
  }
  const seen = [this,...this.querySelectorAll("*")].filter(e => e.checkVisibility({visibilityProperty:true})
    && [...e.childNodes].some(n => n.nodeType === 3 && n.data.trim()))
  const {outlineStyle,outlineWidth,outlineColor} = getComputedStyle(this)
  return {
    text: Math.min(99,...seen.map(e => contrast(e,getComputedStyle(e)[e instanceof SVGElement ? "fill" : "color"]))),
    ring: outlineStyle === "none" || !parseFloat(outlineWidth) ? 99 : contrast(this.parentElement,outlineColor)
  }
}`

test("text and focus rings stay readable, in every state of every control",async () => {
  // A skip link shows only with focus, so a press comes with it.
  const states = {normal:[],hover:["hover"],pressed:["hover","active","focus"],focus:["focus","focus-visible"]}
  const low = []
  let measured = 0
  await Promise.all(["dark","light"].map(async scheme => {
    const page = await open({scheme,reduce:true})
    try {
      await page.send("DOM.enable")
      await page.send("CSS.enable")
      for (const path of PAGES) {
        await page.go(site.origin+path)
        // The docs keep their own theme choice, and "auto" follows the system.
        await page.evaluate('localStorage.setItem("starlight-theme","auto")')
        await page.go(site.origin+path+"?"+scheme)
        await page.evaluate('document.head.append(Object.assign(document.createElement("style"),{textContent:"*{transition:none!important;animation:none!important}"}))')
        await page.evaluate('document.querySelectorAll(".finish").forEach(panel => { panel.hidden = false })')
        await page.send("DOM.getDocument",{depth:-1})
        const all = 'document.querySelectorAll("main,a[href],button,label,summary,select,.finish")'
        for (let i = await page.evaluate(all+".length"); i--;) {
          const {objectId} = (await page.send("Runtime.evaluate",{expression:all+"["+i+"]"})).result
          const call = async code => (await page.send("Runtime.callFunctionOn",{objectId,functionDeclaration:code,returnByValue:true})).result.value
          if (!await call("function() { return this.checkVisibility({visibilityProperty:true}) }")) continue
          const {nodeId} = await page.send("DOM.requestNode",{objectId})
          const name = await call('function() { return (this.textContent.trim() || this.ariaLabel || this.tagName).slice(0,40) }')
          for (const [state,forcedPseudoClasses] of Object.entries(states)) {
            await page.send("CSS.forcePseudoState",{nodeId,forcedPseudoClasses})
            const {text,ring} = await call(measure)
            measured++
            if (text < 4.5 || ring < 3) low.push([scheme,path,name,state,"text "+text.toFixed(2),"ring "+ring.toFixed(2)].join(" | "))
          }
          await page.send("CSS.forcePseudoState",{nodeId,forcedPseudoClasses:[]})
        }
      }
    } finally {
      await page.close()
    }
  }))
  assert(measured > 100)
  assert.deepEqual(low,[])
})
