// Checks the live demo on the home page. It builds the demo from the app first, so a change of the app that the demo
// does not know yet shows here. HELDOUT_APP names another folder with the app.
import assert from "node:assert/strict"
import {execFileSync} from "node:child_process"
import {cpSync, mkdtempSync, readFileSync, readdirSync, rmSync} from "node:fs"
import {tmpdir} from "node:os"
import {join, resolve} from "node:path"
import {after, before, test} from "node:test"
import {fileURLToPath} from "node:url"
import {gzipSync} from "node:zlib"
import {open, serve} from "../scripts/browser.mjs"

const REPO = fileURLToPath(new URL("../../",import.meta.url)), APP = resolve(process.env.HELDOUT_APP || join(REPO,"heldout-app"))
const UI = join(APP,"../desktop/app/src")
const read = (...path) => readFileSync(join(...path),"utf8")

let root, site
before(async () => {
  root = mkdtempSync(join(tmpdir(),"heldout-demo-"))
  cpSync(join(REPO,"site"),root,{recursive:true,filter:path => path !== join(REPO,"site/docs")})
  execFileSync("bun",[join(REPO,"docs-site/demo/build.mjs"),APP,root])
  site = await serve(root)
})
after(async () => {
  await site?.close()
  rmSync(root,{recursive:true,force:true})
})

// The demo moves only in pass(), as far as it is told, so nothing here depends on the speed of this computer.
const clock = `{
  let now = performance.now(), last = 0
  const due = new Map()
  requestAnimationFrame = act => (due.set(++last,act), last)
  cancelAnimationFrame = id => due.delete(id)
  pass = async ms => {
    for (; ms > 0; ms -= 100) {
      now += Math.min(100,ms)
      const acts = [...due.values()]
      due.clear()
      for (const act of acts) act(now)
      // React draws in between.
      await new Promise(done => setTimeout(done))
    }
  }
}`

// Opens a page. Nothing may throw or ask another computer for anything.
async function visit(path, options, use) {
  const page = await open({width:1200,height:700,...options}), wrong = []
  try {
    await page.on("Runtime.exceptionThrown",({exceptionDetails:e}) => wrong.push(e.exception?.description || e.text))
    await page.on("Runtime.consoleAPICalled",({type,args}) => type === "error" && wrong.push(args.map(a => a.value || a.description).join(" ")))
    await page.on("Network.requestWillBeSent",({request:{url}}) => /^(data|about|blob):/.test(url) || url.startsWith(site.origin+"/") || wrong.push("asked for "+url))
    await page.send("Page.enable")
    await page.send("Page.addScriptToEvaluateOnNewDocument",{source:clock})
    await page.go(site.origin+path)
    await use(page)
    assert.deepEqual(wrong,[])
  } finally {
    await page.close()
  }
}

// What the panel says about each agent that works, waits or needs the user, and whether its line can be seen.
const now = `[...document.querySelectorAll(".agent")].map(agent => {
  const text = name => agent.querySelector(name)?.textContent
  const {top,bottom,left,right} = agent.getBoundingClientRect(), box = agent.closest(".agents").getBoundingClientRect()
  return {name:text(".agent-name"),state:agent.dataset.state,word:text(".state"),work:text(".printed"),
    seen:agent.checkVisibility({visibilityProperty:true}) && top >= box.top && bottom <= box.bottom && left >= 0 && right <= innerWidth}
})`
// The same, once the first agents are there.
const agents = '(async () => { while (!document.querySelector(".agent")) await pass(100); return '+now+" })()"
const press = "document.querySelector('.demo > .button').click()"

test("the demo has the packages, the theme and the signs of the app",() => {
  const own = JSON.parse(read(REPO,"docs-site/package.json")).dependencies
  for (const [name,version] of Object.entries(JSON.parse(read(APP,"package.json")).dependencies)) assert.equal(own[name],version,name)
  assert.equal(read(REPO,"site/tokens.css"),read(UI,"tokens.css"),"copy desktop/app/src/tokens.css to site/")
  const signs = read(root,"signs.css")
  for (const name of readdirSync(UI,{recursive:true}).filter(name => name.endsWith(".css"))) {
    for (const [sign] of read(UI,name).matchAll(/--sign-\w+/g)) assert(signs.includes(sign+":"),name+" uses "+sign)
  }
})

test("the download stays small",() => {
  const [main] = read(root,"demo/index.html").match(/index-[\w-]+\.js/), {length} = gzipSync(read(root,"demo",main),{level:9})
  assert(length < 260*1024,Math.round(length/1024)+" KB")
})

for (const [name,options] of [["wide",{width:1200,height:560}],["phone",{width:358,height:740}]]) {
  test("on a "+name+" page every agent has a line with its name, and its state or what it does",() => visit("/demo/",options,async page => {
    const all = await page.evaluate(agents)
    assert(all.length > 3)
    for (const {name,state,word,work,seen} of all) {
      assert(name && seen,name)
      // Whoever works says so with what it does, everybody else with a word.
      assert(state === "working" ? work : word,name+", "+state)
    }
    assert(all.filter(({state}) => state === "working").length > 1)
    assert(await page.evaluate('!!document.querySelector(".agents-waits .arrow")'),"a line shows who waits for whom")
  }))

  test("on a "+name+" page the session answers its question, ends and starts again",() => visit("/demo/",options,async page => {
    const states = new Set()
    // Lets the session go on until something is so. No agent's line may ever be out of sight.
    const until = async (what,seconds,so) => {
      for (let i = 0; i < seconds; i++) {
        const all = await page.evaluate("pass(1000).then(() => "+now+")")
        for (const {name,state,seen} of all) assert(states.add(state) && seen,name+", "+state)
        if (await so(all)) return all
      }
      assert.fail(what+" within "+seconds+" seconds")
    }
    const asks = () => page.evaluate('!!document.querySelector(".ask")')
    const stuck = await until("a question comes",30,asks)
    assert(stuck.some(({state}) => state === "asks"),"the agent that asks stands out")
    await until("it gets its answer",10,async () => !await asks())
    await until("all agents leave the panel",60,all => !all.length)
    assert(states.has("returned"),"one result goes back")
    // The last one leaves with its report. Its check and a rest come before the start.
    await until("the session starts again",40,all => all.some(({state}) => state === "working"))
  }))
}

test("the only button stops the demo and lets it go on",() => visit("/demo/",{},async page => {
  const text = 'document.querySelector(".window").innerText', later = "pass(4000).then(() => "+text+")"
  await page.evaluate(agents)
  assert.equal(await page.evaluate('[...document.querySelectorAll("button,a[href],input,textarea,[tabindex]")].filter(e => !e.closest("[inert]")).map(e => e.textContent).join()'),"Pause the demo")
  await page.evaluate(press)
  const before = await page.evaluate("pass(100).then(() => "+text+")")
  assert.equal(await page.evaluate(later),before)
  await page.evaluate(press)
  assert.notEqual(await page.evaluate(later),before)
}))

// Who works, whose sign goes on moving, in how many different steps, and what moves in the panel at all.
const moving = `new Promise(done => setTimeout(done,300)).then(() => {
  const running = element => element.getAnimations({subtree:true}).filter(({playState}) => playState === "running")
  const lines = [...document.querySelectorAll(".agent")], signs = lines.map(line => running(line).filter(({effect}) => effect.getTiming().iterations === Infinity))
  return {works:lines.map(line => "works" in line.dataset),moves:signs.map(({length}) => length > 0),
    steps:new Set(signs.flat().map(({startTime}) => startTime)).size,all:running(document.querySelector(".agents")).length}
})`

test("a sign moves as long as its agent works, all of them in one step, and a pause stops it",() => visit("/demo/",{},async page => {
  await page.evaluate(agents)
  // By then one of them has started later than another.
  await page.evaluate("pass(12000)")
  const {works,moves,steps} = await page.evaluate(moving)
  assert(works.filter(Boolean).length > 1 && works.includes(false),"some work and some do not")
  assert.deepEqual([moves,steps],[works,1])
  await page.evaluate(press)
  assert.equal((await page.evaluate(moving)).all,0)
  await page.evaluate(press)
  assert.deepEqual((await page.evaluate(moving)).moves,works)
}))

test("a pause while lines still open leaves all of them whole",() => visit("/demo/",{},async page => {
  await page.evaluate(agents)
  await page.evaluate(press)
  const hidden = `[...document.querySelectorAll(".agent, .agent *")].filter(node => getComputedStyle(node).clipPath !== "none" || getComputedStyle(node).opacity !== "1").length`
  // The box that uncovers a text has gone past its end.
  const covered = `[...document.querySelectorAll(".agent .printed")].filter(node => new DOMMatrix(getComputedStyle(node,"::after").transform).e < node.offsetWidth).length`
  assert.deepEqual([await page.evaluate(hidden),await page.evaluate(covered)],[0,0])
}))

test("without motion nothing in the panel moves, also while the demo plays",() => visit("/demo/",{reduce:true},async page => {
  await page.evaluate(agents)
  await page.evaluate(press)
  await page.evaluate("pass(3000)")
  const {works,all} = await page.evaluate(moving)
  assert(works.includes(true))
  assert.equal(all,0)
}))

test("without motion the demo stands on a frame with agents at work, and plays only when asked",() => visit("/demo/",{reduce:true},async page => {
  const still = await page.evaluate(agents), states = still.map(({state}) => state)
  assert(states.filter(state => state === "working").length > 1 && states.includes("asks"),states.join())
  assert.deepEqual(await page.evaluate("pass(4000).then(() => "+now+")"),still)
  assert.equal(await page.evaluate('document.querySelector(".demo > .button").textContent'),"Play the demo")
  await page.evaluate(press)
  assert.notDeepEqual(await page.evaluate("pass(9000).then(() => "+now+")"),still)
}))

test("the demo stops for whoever asks for less motion while it plays, until they play it",() => visit("/demo/",{},async page => {
  const text = 'document.querySelector(".window").innerText', later = "pass(4000).then(() => "+text+")"
  await page.evaluate(agents)
  const told = page.evaluate('new Promise(done => matchMedia("(prefers-reduced-motion: reduce)").addEventListener("change",() => setTimeout(done)))')
  await page.media([{name:"prefers-reduced-motion",value:"reduce"}])
  await told
  assert.equal(await page.evaluate('document.querySelector(".demo > .button").textContent'),"Play the demo")
  const still = await page.evaluate("pass(100).then(() => "+text+")")
  assert.equal(await page.evaluate(later),still)
  await page.evaluate(press)
  assert.notEqual(await page.evaluate(later),still)
}))

// The page loads the theme, and the app brings the colors for this mode. So those have to come last.
test("in a contrast theme the demo has the colors of the system, and every sign stays",() => visit("/demo/",{reduce:true},async page => {
  await page.media([{name:"forced-colors",value:"active"}])
  await page.evaluate(agents)
  assert.deepEqual(await page.evaluate(`(() => {
    const probe = document.body.appendChild(document.createElement("i")), names = new Map()
    for (const name of ["Canvas","CanvasText","Highlight"]) {
      probe.style.color = name
      names.set(getComputedStyle(probe).color,name)
    }
    const color = (element,name,part) => names.get(getComputedStyle(element,part)[name])
    const signs = [...document.querySelectorAll(".agent .sign")]
      .map(sign => color(sign,sign.dataset.state === "working" ? "borderTopColor" : "backgroundColor","::before"))
    return [color(document.querySelector(".window"),"backgroundColor"),...new Set(signs)].sort()
  })()`),["Canvas","CanvasText","Highlight"])
}))

test("the demo rests while nobody can see it",() => visit("/",{width:390,height:200},async page => {
  // Whether it moves within two seconds of its clock, once the browser has told it what can be seen.
  const moves = () => page.evaluate(`(async () => {
    const demo = document.querySelector("iframe").contentWindow
    while (!demo.document.querySelector(".agent")) await demo.pass(100)
    await new Promise(done => setTimeout(done,200))
    const text = () => demo.document.querySelector(".window").innerText
    await demo.pass(100)
    const from = text()
    await demo.pass(2000)
    return text() !== from
  })()`)
  assert(!await moves(),"below the first screen")
  await page.evaluate('document.querySelector("iframe").scrollIntoView()')
  assert(await moves(),"in sight")
}))

test("the demo leaves the focus and the keys to the page",() => visit("/",{width:1440,height:900},async page => {
  const key = async (key,code,modifiers = 0) => {
    for (const type of ["keyDown","keyUp"]) await page.send("Input.dispatchKeyEvent",{type,key,code:key,windowsVirtualKeyCode:code,modifiers})
  }
  const focus = () => page.evaluate(`(() => {
    const demo = document.querySelector("iframe").contentDocument, {activeElement} = document
    return (activeElement.tagName === "IFRAME" ? demo.activeElement : activeElement).textContent.trim().slice(0,40)
  })()`)
  await page.evaluate(`(async () => {
    const demo = document.querySelector("iframe").contentWindow
    while (!demo.document.querySelector(".agent")) await demo.pass(100)
    await demo.pass(3000)
  })()`)
  assert.equal(await page.evaluate("document.activeElement === document.body"),true)
  await page.evaluate('document.querySelector(".primary").focus()')
  await key("Tab",9)
  assert.equal(await focus(),"Pause the demo")
  // The app opens Settings with this key, which is Ctrl or Cmd by system, and loads them first.
  for (const modifiers of [2,4]) await key(",",188,modifiers)
  await page.evaluate("new Promise(done => setTimeout(done,500))")
  assert.equal(await page.evaluate('!!document.querySelector("iframe").contentDocument.querySelector(".screen")'),false)
  await key("Tab",9)
  assert.equal(await focus(),"Privacy")
}))

test("the demo has a title and its story in words",() => visit("/",{width:1440,height:900},async page => {
  assert.equal(await page.evaluate('document.querySelector("iframe").title'),"Live demo of the Heldout window")
  const names = await page.evaluate('(async () => { const demo = document.querySelector("iframe").contentWindow; return demo.eval('+JSON.stringify(agents)+") })()")
  const story = await page.evaluate('document.querySelector(".demo p").textContent')
  for (const {name} of names) assert(story.includes(name),name)
}))

test("without JavaScript a whole picture stands in for the demo",async () => {
  for (const [width,name] of [[1440,"still.webp"],[390,"still-narrow.webp"],[320,"still-narrow.webp"]]) {
    await visit("/",{width,height:900,scripts:false},async page => assert.deepEqual(await page.evaluate(`(() => {
      const img = document.querySelector(".demo img"), {left,right,width,height} = img.getBoundingClientRect()
      return {name:img.currentSrc.split("/").pop(),demo:document.querySelector("iframe").checkVisibility(),
        // A box with the shape of the picture cuts nothing off.
        whole:left >= 0 && right <= innerWidth && Math.abs(width/height-img.naturalWidth/img.naturalHeight) < 0.01}
    })()`),{name,demo:false,whole:true},width+"px"))
  }
})
