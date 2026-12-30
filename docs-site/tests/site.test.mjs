// Checks the built site. Run `bun run --cwd docs-site build` first, then `node --test docs-site/tests/*.test.mjs`.
import assert from "node:assert/strict"
import {existsSync, readFileSync, readdirSync} from "node:fs"
import {join} from "node:path"
import {after, before, test} from "node:test"
import {fileURLToPath} from "node:url"
import {open, serve} from "../scripts/browser.mjs"
import {ROOT_PAGES} from "../src/plugins/root-pages.mjs"

const REPO = fileURLToPath(new URL("../../",import.meta.url)), SITE = join(REPO,"site")
const HOME = "https://heldout.app", GITHUB = "https://github.com/JayceBordelon/heldout"
const LATEST = GITHUB+"/releases/latest", FILES = LATEST+"/download/Heldout-Desktop-"
const INSTALL = ["# Heldout\n","Heldout-Desktop-linux-x64.tar.gz","Heldout-Desktop-arm64.dmg","Heldout-Desktop-x64.dmg","SHA256SUMS"]
const MARKDOWN = "text/markdown, text/html, */*", ICON = 'href="/brand/tab-icon.svg"'
const LOGO = ['src="/brand/name-on-dark.svg" alt="Heldout"',ICON,HOME+"/og.png"]
const read = (...path) => readFileSync(join(REPO,...path),"utf8")
// Every page that people see.
const DOCS = readdirSync(join(REPO,"docs")).filter(name => name.endsWith(".md")).map(name => name.slice(0,-3))
const PAGES = ["/","/missing","/docs/architecture/",...DOCS.map(name => ROOT_PAGES.includes(name) ? "/"+name : name === "index" ? "/docs/" : "/docs/"+name+"/")]

let site
before(async () => {
  assert(existsSync(join(SITE,"llms.txt")),"build the docs first")
  site = await serve(SITE)
})
after(() => site?.close())

test("every route answers people and agents as expected",async () => {
  // Path, Accept header, status, then the content type and what the text holds, or where a redirect goes.
  const routes = [
    ["/","text/html",200,"text/html",['<a class="skip" href="/llms.txt"','type="text/markdown" href="/index.md"','<a href="/docs"','<a href="/privacy"','<a href="/terms"','class="button primary" href="'+FILES+'arm64.dmg"',...LOGO]],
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
    ["/docs","text/html",200,"text/html",["<title>Heldout docs</title>",'type="text/markdown" href="/docs/index.md"',ICON,HOME+"/og.png"]],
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
    ["/docs/architecture/",MARKDOWN,200,"text/html",[ICON]],
    ["/missing","text/html",404,"text/html",['<a class="button primary" href="/"','<a class="button" href="/docs"',...LOGO]],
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
    const [address] = prompt.match(/https:\/\/heldout\.app\/\S+/), steps = await fetch(site.origin+new URL(address).pathname)
    assert.equal(steps.status,200)
    assert.match(await steps.text(),/^### Get the app$/m)
    assert.deepEqual(left,[])
  } finally {
    await page.close()
  }
})

test("every page fits every screen, with one main heading, every control in reach and a clean console",async () => {
  const wrong = []
  // 800 and 1152 are the narrowest with two and with three columns.
  await Promise.all([320,390,800,900,1152,1440,1920].map(async width => {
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
        const {over,headings,covered,cut} = await page.evaluate(`({
          over:document.documentElement.scrollWidth-innerWidth,
          headings:document.querySelectorAll("h1").length,
          // Only a folder tree may scroll, on a narrow page.
          cut:[...document.querySelectorAll(innerWidth < 1000 ? "pre:not([data-language=text]) .code" : "pre .code")].filter(line => {
            const text = document.createRange()
            line.scrollIntoView({block:"center",behavior:"instant"})
            text.selectNodeContents(line)
            // One letter before the end, because the space after a row hangs out of it.
            return [...text.getClientRects()].some(({right,y,height}) => !line.closest("pre").contains(document.elementFromPoint(right-10,y+height/2)))
          }).concat([...document.querySelectorAll("table,.title-wrapper")].filter(part => part.scrollWidth > part.clientWidth)).map(part => part.textContent.trim().slice(0,40)),
          // The links to skip to the content have no size until they get the focus.
          covered:[...document.querySelectorAll("a[href]:not(body > a),button,summary,select")].filter(control => {
            if (!control.checkVisibility({visibilityProperty:true})) return false
            control.scrollIntoView({block:"center",behavior:"instant"})
            const [{x,y,width,height}] = control.getClientRects()
            return !control.contains(document.elementFromPoint(x+width/2,y+height/2))
          }).map(control => control.textContent.trim())
        })`)
        if (over > 0) note(over+"px too wide")
        if (headings !== 1) note(headings+" main headings")
        if (covered.length) note("something covers "+covered.join(", "))
        if (cut.length) note("the end is missing from "+cut.join(", "))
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
    "docs-site/src/architecture/page.css","docs-site/src/diagrams/tree.mjs",...readdirSync(join(REPO,"docs-site/src/components")).map(name => "docs-site/src/components/"+name)]
  for (const file of files) assert.doesNotMatch(read(file),/#([\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})\b|\b(rgb|hsl|hwb|lab|lch|oklab|oklch)a?\(/i,file)
  // The pictures for GitHub hold the values themselves.
  const [dark,light] = read("site/tokens.css").split(":root[data-appearance")
  for (const name of readdirSync(join(REPO,"docs/diagrams"))) {
    for (const [color] of read("docs/diagrams",name).matchAll(/#[\da-f]{6}\b/g)) assert((name.endsWith("-light.svg") ? light : dark).includes(color),name+" has "+color)
  }
})

test("the animation shows every step whole on every screen",async () => {
  const wrong = []
  await Promise.all([320,390,660,1000].map(async width => {
    const page = await open({width,height:800,reduce:true})
    try {
      for (const place of ["","ask/claude/you/1","ask/queue/orch/1","ask/queue/you/1"]) {
        await page.go(site.origin+"/docs/architecture/?embed&"+place+"#"+place)
        const {steps,cut} = await page.evaluate(`(async () => {
          const next = document.querySelector("#next"), cut = []
          for (let steps = 1;; steps++) {
            await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))
            for (const part of document.querySelectorAll("html,.first,.second,.steps button,.choices > div,.tabs,.nav"))
              if (part.checkVisibility({visibilityProperty:true}) && part.scrollWidth > part.clientWidth) cut.push(location.hash+" "+part.innerText.trim().slice(0,60))
            if (next.ariaDisabled === "true") return {steps,cut}
            next.click()
          }
        })()`)
        assert(steps > 6,place)
        wrong.push(...cut.map(part => width+" "+part))
      }
    } finally {
      await page.close()
    }
  }))
  assert.deepEqual(wrong,[])
})

// Opens the animation several times as fast.
async function play(speed, use) {
  const page = await open()
  try {
    await page.send("Animation.enable")
    await page.send("Animation.setPlaybackRate",{playbackRate:speed})
    await page.go(site.origin+"/docs/architecture/")
    await use(page)
  } finally {
    await page.close()
  }
}

test("Play goes through a flow to its end",() => play(20,async page => {
  assert.deepEqual(await page.evaluate(`(async () => {
    const play = document.querySelector("#play"), seen = []
    play.click()
    while (play.textContent.trim() !== "Replay") {
      if (location.hash !== seen.at(-1)) seen.push(location.hash)
      await new Promise(done => setTimeout(done))
    }
    return seen
  })()`),[1,2,3,4,5,6,7,8].map(step => "#start/"+step))
}))

test("a message to several agents leaves the daemon once for each of them",() => play(20,async page => {
  // The lines at both ends of every way the message takes in a step.
  const ways = place => page.evaluate(`(async () => {
    const map = document.querySelector(".map"), letter = document.querySelector(".letter"), ways = []
    const at = ({y}) => [...map.querySelectorAll(".line.open")].find(line => Math.abs(line.querySelector(".tip").getBoundingClientRect().y-map.getBoundingClientRect().y-y) < 1).dataset.line
    const watch = new MutationObserver(() => {
      const way = document.createElementNS("http://www.w3.org/2000/svg","path")
      way.setAttribute("d",letter.style.offsetPath.match(/"(.+)"/)[1])
      ways.push([0,way.getTotalLength()].map(length => at(way.getPointAtLength(length))).join(" to "))
    })
    watch.observe(letter,{attributeFilter:["style"]})
    location.hash = "${place}"
    while (ways.length < 3) await new Promise(done => setTimeout(done,10))
    watch.disconnect()
    return ways
  })()`)
  assert.deepEqual(await ways("split/1"),["orch to daemon","daemon to w4","daemon to w12"])
  assert.deepEqual(await ways("split/3"),["w4 to daemon","daemon to w9","daemon to w10"])
}))

test("Pause holds a step wherever it is, and Play goes on from there",() => play(4,async page => {
  const [words,message,back] = await page.evaluate(`(async () => {
    const play = document.querySelector("#play"), map = document.querySelector(".map"), letter = document.querySelector(".letter")
    const wait = ms => new Promise(done => setTimeout(done,ms)), way = () => letter.classList.contains("on") ? parseFloat(getComputedStyle(letter).offsetDistance) : 0
    const look = () => [location.hash,way(),map.innerText,map.querySelector(".printed > span").offsetWidth].join()
    // Twice as long as the rest of the step takes.
    const held = async () => { play.click(); await wait(50); const seen = [look()]; await wait(1000); return [...seen,look()] }
    play.click()
    await wait(50)
    const words = await held()
    play.click()
    while (!way()) await wait(5)
    const message = await held(), from = way()
    play.click()
    let back = 100
    while (way()) { back = Math.min(back,way()-from); await wait(5) }
    while (location.hash === "#start/1") await wait(10)
    return [words,message,back]
  })()`)
  assert.equal(words[1],words[0])
  assert.equal(message[1],message[0])
  assert(back >= 0,"the message starts again "+back+"%")
}))

test("the arrow keys lead from the step with the focus to its neighbors",async () => {
  const page = await open({reduce:true})
  try {
    await page.go(site.origin+"/docs/architecture/#start/4")
    await page.evaluate('document.querySelector("#p-start .steps button").focus()')
    const press = key => page.evaluate(`(() => {
      document.activeElement.dispatchEvent(new KeyboardEvent("keydown",{key:"${key}",bubbles:true}))
      return [location.hash,document.activeElement.firstElementChild.textContent]
    })()`)
    assert.deepEqual(await press("ArrowRight"),["#start/2","2"])
    assert.deepEqual(await press("ArrowLeft"),["#start/1","1"])
    assert.deepEqual(await press("ArrowLeft"),["#start/1","1"],"nothing comes before the first")
  } finally {
    await page.close()
  }
})

// Opens a page of the docs on a phone.
async function phone(path, scripts, use) {
  const page = await open({width:390,height:844,scripts})
  try {
    await page.go(site.origin+path)
    return await use(page)
  } finally {
    await page.close()
  }
}

test("How it works shows the animation, and only the link to its steps where scripts are off",async () => {
  const look = page => page.evaluate(`({
    animation:document.querySelector(".heldout-diagram iframe").checkVisibility(),
    link:document.querySelector(".heldout-diagram a").getBoundingClientRect().bottom < innerHeight
  })`)
  assert((await phone("/docs/how-it-works/",true,look)).animation)
  assert.deepEqual(await phone("/docs/how-it-works/",false,look),{animation:false,link:true})
})

test("on a phone, Menu shows and hides all pages, without JavaScript too",async () => {
  for (const scripts of [false,true]) await phone("/docs/config/",scripts,async page => {
    // How many pages can be pressed.
    const shown = () => page.evaluate(`[...document.querySelectorAll(".pages a")].filter(link => {
      const {x,y,width,height} = link.getBoundingClientRect()
      return link.contains(document.elementFromPoint(x+width/2,y+height/2))
    }).length`)
    const press = async () => {
      const {x,y} = await page.evaluate('document.querySelector(".menu summary").getBoundingClientRect().toJSON()')
      for (const type of ["mousePressed","mouseReleased"]) await page.send("Input.dispatchMouseEvent",{type,x:x+9,y:y+9,button:"left",clickCount:1})
      return shown()
    }
    assert.equal(await shown(),0)
    assert.equal(await press(),DOCS.length,scripts ? "with scripts" : "without scripts")
    assert.equal(await press(),0)
    if (!scripts) return
    await press()
    for (const type of ["keyDown","keyUp"]) await page.send("Input.dispatchKeyEvent",{type,key:"Escape",code:"Escape",windowsVirtualKeyCode:27})
    assert.deepEqual([await shown(),await page.evaluate("document.activeElement.textContent")],[0,"Menu"],"after Escape")
  })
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
