// Checks the live demo on the home page. It builds the demo from desktop/ui first, so a change in
// the app that the demo's bridge does not know yet shows here.
import assert from "node:assert/strict"
import {execFileSync} from "node:child_process"
import {cpSync, mkdtempSync, readFileSync, rmSync} from "node:fs"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {after, before, test} from "node:test"
import {fileURLToPath} from "node:url"
import {gzipSync} from "node:zlib"
import {drive} from "../demo/drive.mjs"
import {open, serve} from "../scripts/browser.mjs"

const REPO = fileURLToPath(new URL("../../",import.meta.url))
const json = path => JSON.parse(readFileSync(join(REPO,path),"utf8"))

let root, site
before(async () => {
  root = mkdtempSync(join(tmpdir(),"fern-demo-"))
  cpSync(join(REPO,"site"),root,{recursive:true,filter:path => path !== join(REPO,"site/docs")})
  execFileSync("bun",[join(REPO,"docs-site/demo/build.mjs"),join(REPO,"desktop/ui"),root])
  site = await serve(root)
})
after(async () => {
  await site?.close()
  rmSync(root,{recursive:true,force:true})
})

// Opens the home page and hands it over. Nothing may throw or ask another computer for anything.
async function visit(options, use) {
  const page = await open({width:1440,height:900,...options}), wrong = []
  try {
    await page.on("Runtime.exceptionThrown",({exceptionDetails:e}) => wrong.push(e.exception?.description || e.text))
    await page.on("Runtime.consoleAPICalled",({type,args}) => type === "error" && wrong.push(args.map(a => a.value || a.description).join(" ")))
    await page.on("Network.requestWillBeSent",({request:{url}}) => /^(data|about|blob):/.test(url) || url.startsWith(site.origin+"/") || wrong.push("asked for "+url))
    await use(page)
    assert.deepEqual(wrong,[])
  } finally {
    await page.close()
  }
}

// A visitor with a real mouse and keyboard.
const codes = {Enter:13,Escape:27}
const hands = page => ({
  async click(selector) {
    // Rows of the tree slide to their place first.
    const at = await page.evaluate(`(async () => {
      const frame = document.querySelector(".window iframe"), node = demo.document.querySelector(${JSON.stringify(selector)})
      node.scrollIntoView({block:"nearest"})
      let last, still = 0
      while (still < 3) {
        await new Promise(done => requestAnimationFrame(done))
        const now = JSON.stringify(node.getBoundingClientRect())
        still = now === last ? still+1 : 0
        last = now
      }
      const box = frame.getBoundingClientRect(), {x,y,width,height} = node.getBoundingClientRect(), scale = box.width/frame.offsetWidth
      return {x:box.x+(x+width/2)*scale,y:box.y+(y+height/2)*scale}
    })()`)
    for (const type of ["mouseMoved","mousePressed","mouseReleased"]) {
      await page.send("Input.dispatchMouseEvent",{type,...at,button:"left",clickCount:1})
    }
  },
  async key(key) {
    const text = key.length === 1 ? key : key === "Enter" ? "\r" : undefined
    await page.send("Input.dispatchKeyEvent",{type:"keyDown",key,text,windowsVirtualKeyCode:codes[key]})
    await page.send("Input.dispatchKeyEvent",{type:"keyUp",key,windowsVirtualKeyCode:codes[key]})
  },
  async write(text) {
    await this.click("#message")
    for (const letter of text) await this.key(letter)
  },
  async send(text) {
    await this.write(text)
    await this.key("Enter")
  },
  text:selector => page.evaluate(`demo.document.querySelector(${JSON.stringify(selector)}).innerText`),
  scrolled:selector => page.evaluate(`demo.document.querySelector(${JSON.stringify(selector)}).scrollTop`),
  wait:ms => page.evaluate(`pass(${ms})`)
})
const chat = page => page.evaluate('demo.document.getElementById("messages").innerText')
const fresh = 'new Promise(done => { const look = () => { const all = document.querySelectorAll(".window iframe"); all.length === 1 && all[0].contentWindow !== demo && all[0].contentWindow.fern?.end ? done(true) : requestAnimationFrame(look) }; look() })'

test("the story uses models Fern offers and leaves the review to one that wrote none of the code",() => {
  const {tasks, agents, grades, chapters} = json("docs-site/demo/story.json")
  const offered = json("cli/models.json").routes.filter(route => route.available !== false)
  const reviewers = new Set(), writers = new Set()
  for (const [id,{task, model, effort}] of Object.entries(agents)) {
    assert(offered.some(route => route.id === model && route.efforts.includes(effort)),id+" uses "+model+" with "+effort)
    ;(tasks[task].kind === "review" ? reviewers : writers).add(model)
  }
  assert(reviewers.size)
  for (const model of reviewers) assert(!writers.has(model),model+" reviews its own work")
  // Commands and paths keep their own signs.
  const words = JSON.stringify([tasks,agents,grades,chapters.map(({beats}) => beats.filter(([,verb]) => /^(say|mail|ask|reply|answer|tell|prompt)$/.test(verb)))])
  assert.doesNotMatch(words,/[—;]|new chat|recent chats|worker/i)
})

test("each criterion follows from its task, and no agent hears that its work is graded",() => {
  const {tasks, agents, grades, chapters} = json("docs-site/demo/story.json"), beats = chapters.flatMap(({beats}) => beats)
  const {areas} = json("prompts/rubric-library.json"), practices = Object.values(areas).flatMap(({criteria}) => criteria.map(({practice}) => practice))
  const children = new Set(beats.filter(([,verb]) => verb === "spawn").flatMap(([,,,ids]) => ids))
  const ids = new Set(), followUps = []
  for (const [id,{brief, rubric}] of Object.entries(tasks)) {
    // Only the Orchestrator writes rubrics. An agent checks its own child tasks without one.
    assert.equal(!rubric,children.has(id),id)
    if (!rubric) continue
    assert(id === "t2" ? rubric.length === 1 : rubric.length > 3 && rubric.length < 9,id)
    for (const [name,area,pass,,kind,text] of rubric) {
      ids.add(name)
      assert(areas[area],id+" "+name+" has an area the library does not know")
      if (kind === "task") assert(brief.includes(text),id+" "+name+" quotes what its task does not say")
      if (kind === "practice") assert(practices.includes(text),id+" "+name+" names a practice the library does not know")
      for (const number of pass.match(/\b\d[\d.,]*\b/g) || []) assert(brief.includes(number),id+" "+name+" invents "+number)
    }
    const latest = {}
    for (const [name, result, evidence,, followUp] of grades[id].flat()) {
      assert(evidence,id+" "+name)
      if (followUp) followUps.push([id,name,followUp])
      latest[name] = result
    }
    assert.deepEqual(latest,Object.fromEntries(rubric.map(([name]) => [name,"pass"])),id)
  }
  assert.deepEqual(followUps.map(([id,name]) => [id,name]),[["t4","D1"]])
  const heard = JSON.stringify([Object.values(tasks).map(({brief, added}) => [brief,added]),Object.values(agents),
    followUps.map(([,,text]) => text),beats.filter(([,verb]) => /^(tell|mail|ask|answer)$/.test(verb)).map(beat => beat.at(-1))])
  for (const words of [/\b(rubric|criteri|grad(e|ed|es|er|ing)\b|scor(e|ing)|accepted|attempt|objection|returned)/i,new RegExp("\\b("+[...ids].join("|")+")\\b")]) {
    assert.equal(heard.match(words)?.[0],undefined)
  }
})

test("the download stays small",() => {
  const {length} = gzipSync(readFileSync(join(root,"demo.js")),{level:9})
  assert(length < 200*1024,Math.round(length/1024)+" KB")
})

test("the story plays to its end by itself and starts again in a fresh frame",async () => {
  for (const [width,height] of [[1440,900],[390,844]]) await visit({width,height},async page => {
    await drive(page,site.origin)
    const {most, last, said} = await page.evaluate(`(async () => {
      let most = 0
      const count = name => parseInt(demo.document.body.innerText.match(new RegExp("(\\\\d+) "+name))?.[1] || 0)
      while (!demo.fern.state.over) {
        await pass(640)
        most = Math.max(most,count("running"))
        // One session, and the Orchestrator names a model for every task it queues.
        const wrong = demo.document.body.innerText.match(/new chat|recent chats|no route yet/i)
        if (wrong) throw new Error("The demo shows "+wrong)
      }
      if (demo.innerWidth < 820) demo.document.getElementById("sidebar-toggle").click()
      await pass(320)
      return {most,last:[count("running"),count("queued"),count("done")],said:demo.document.getElementById("messages").innerText}
    })()`)
    assert(most > 4 && most <= 8,most+" agents at once")
    assert.deepEqual(last,[0,0,14])
    assert.match(said,/^Take issue #2318 and get it ready to merge\.[^]*Yes, up to 1 s\.[^]*#2318 is ready to merge\.\n/)
    // Someone who is inside the demo stays inside it.
    await page.evaluate('document.querySelector(".window iframe").focus()')
    await page.evaluate("go()")
    assert(await page.evaluate(fresh))
    assert.equal(await page.evaluate("document.activeElement.tagName"),"IFRAME")
  })
})

test("whatever a visitor does, the story still ends",{concurrency:3},async t => {
  const script = "This demo follows a script"
  // What the visitor does, when, how, then what the chat says at the end and what else is true.
  const cases = [
    ["writes during a reply",3.5,v => v.send("What is Orchid?"),new RegExp("What is Orchid\\?[^]*"+script)],
    ["writes while nothing runs",21.5,v => v.send("Can I try this?"),new RegExp("Can I try this\\?[^]*"+script)],
    ["writes before the story does",.1,v => v.send("Hello there"),new RegExp("^Hello there[^]*"+script+"[^]*Take issue #2318")],
    ["leaves half a message at the start",.1,v => v.write("Hel"),/^Take issue #2318/],
    ["leaves half a message before the question",30,v => v.write("I wonder"),/^(?![^]*I wonder)[^]*Yes, up to 1 s/],
    ["answers the question first",35.2,async v => {
      await v.click("#question .ask")
      await v.send("No, 500 ms at most.")
    },/^(?![^]*Yes, up to 1 s)[^]*No, 500 ms at most/],
    ["stops a reply",2.2,async v => {
      await v.click("#subject")
      await v.key("Escape")
    },/Stopped after[^]*#2318 is ready to merge\.\n/],
    ["stops at the approval",86.4,async v => {
      await v.wait(900)
      await v.click("#escape")
    },/the PR is not open/],
    ["declines the pull request",86.4,async v => {
      await v.wait(900)
      await v.click("#prompt-box button:not(.positive)")
    },/the PR is not open/],
    ["opens an agent and its changes",36.5,async v => {
      await v.click(".node[data-key=t5]")
      await v.wait(400)
      await v.click("#changes")
      await v.wait(400)
    },/#2318 is ready to merge\.\n/,'!demo.document.getElementById("viewer").hidden && /\\.ts/.test(demo.document.getElementById("viewer").innerText)'],
    ["reads the card of another agent",24,async v => {
      await v.click(".node[data-key=t6]")
      await v.wait(8000)
      assert.match(await v.text("#card"),/^Per-region search index/)
      assert.equal(await v.scrolled("#card"),0)
    },/#2318 is ready to merge\.\n/],
    ["clears what was allowed for the session",21.5,async v => {
      await v.click("#settings")
      await v.click("#permissions-panel summary")
      await v.click("#end-grants")
      await v.click("#settings-done")
    },/Claude Code was stopped\. The next message resumes its session in a new process\.[^]*#2318 is ready to merge\.\n/],
    ["folds a branch",25,async v => {
      await v.click(".node[data-key=t4] .toggle")
      await v.wait(400)
    },/#2318 is ready to merge\.\n/],
    ["keeps an own file open",50,async v => {
      await v.click("#viewer-toggle")
      await v.wait(400)
    },/#2318 is ready to merge\.\n/,'!demo.document.getElementById("viewer").hidden'],
    ["writes during the approval",86.4,async v => {
      await v.wait(900)
      await v.send("One moment")
      await v.wait(100)
      assert.match(await v.text("#outbox"),/Waiting for your answer above[^]*One moment/)
    },new RegExp("One moment[^]*"+script+"[^]*#2318 is ready to merge\\.\n")],
    ["changes a message that waits",86.4,async v => {
      await v.wait(900)
      await v.send("One moment")
      await v.wait(100)
      await v.click("#outbox [aria-label^=Remove]")
      await v.wait(100)
    },/^(?![^]*One moment)[^]*#2318 is ready to merge\.\n/],
    ["wants a new session while agents work",21.5,async v => {
      await v.send("/restart")
      await v.wait(100)
      assert.match(await v.text("#blocked"),/Finish or cancel these first/)
    },/#2318 is ready to merge\.\n/],
    ["starts over",95,async v => {
      await v.send("/restart")
      await v.wait(100)
    },/^/,'demo.fern.state.over === "again"']
  ]
  await Promise.all(cases.map(([name,at,does,says,holds = "true"]) => t.test(name,() => visit({},async page => {
    await drive(page,site.origin)
    await page.evaluate(`seek(${at})`)
    await does(hands(page))
    await page.evaluate("seek(999)")
    assert.match(await chat(page),says)
    assert(await page.evaluate(holds),holds)
  }))))
})

test("without motion the demo waits for the button, plays once and rests",() => visit({reduce:true},async page => {
  const look = () => page.evaluate('[document.querySelectorAll(".window iframe").length,document.querySelector(".pause").ariaLabel]')
  await page.go(site.origin+"/")
  assert.match(await page.evaluate('document.querySelector(".window img").currentSrc'),/demo-busy-dark/)
  assert.deepEqual(await look(),[0,"Play the demo"])
  await drive(page,site.origin)
  assert.deepEqual(await look(),[1,"Pause the demo"])
  await page.evaluate("seek(999)")
  await page.evaluate(`new Promise(done => {
    new MutationObserver(done).observe(document.querySelector(".pause"),{attributeFilter:["aria-label"]})
    go()
  })`)
  assert.deepEqual(await look(),[1,"Play the demo"])
  assert.match(await chat(page),/#2318 is ready to merge\.\n/)
  await page.evaluate('document.querySelector(".pause").click()')
  assert(await page.evaluate(fresh))
}))

test("without JavaScript a picture shows the demo at work",() => visit({scheme:"light"},async page => {
  await page.send("Emulation.setScriptExecutionDisabled",{value:true})
  await page.send("Page.navigate",{url:site.origin+"/"})
  const look = '(() => { const img = document.querySelector(".window img"); return img?.complete && [img.currentSrc.split("/").pop(),img.alt.length > 100,document.querySelector(".pause").checkVisibility()] })()'
  let seen
  while (!(seen = await page.evaluate(look).catch(() => null)));
  assert.deepEqual(seen,["demo-busy-light.webp",true,false])
}))

test("the demo runs only while someone can see it",() => visit({},async page => {
  await page.go(site.origin+"/")
  // Whether the demo's clock moves within a few frames of the page.
  const moves = () => page.evaluate(`(async () => {
    const frames = async n => { while (n--) await new Promise(done => requestAnimationFrame(done)) }
    while (!document.querySelector(".window iframe")?.contentWindow.fern?.end) await frames(1)
    await frames(4)
    const {state} = document.querySelector(".window iframe").contentWindow.fern, from = state.idle
    await frames(6)
    return state.idle > from
  })()`)
  assert(await moves())
  const press = () => page.evaluate('document.querySelector(".pause").click()')
  await press()
  assert(!await moves(),"paused")
  await press()
  assert(await moves(),"played on")
  const hide = value => page.evaluate(`Object.defineProperty(document,"hidden",{value:${value},configurable:true}), document.dispatchEvent(new Event("visibilitychange"))`)
  await hide(true)
  assert(!await moves(),"in a hidden tab")
  await hide(false)
  assert(await moves(),"back in front")
  // A phone on its side has no room for the demo.
  await page.resize(844,390)
  assert(!await moves(),"off screen")
  await page.resize(390,844)
  assert(await moves(),"back on screen")
}))

test("the home page fits one screen and keeps the pause button clear of the demo",() => visit({},async page => {
  await page.go(site.origin+"/")
  const wrong = []
  for (const [width,height] of [[360,640],[390,844],[430,932],[768,1024],[1024,768],[1280,720],[1366,768],[1440,900],[1920,1080],[2560,1300]]) {
    await page.resize(width,height)
    const {over, shown, clear, size} = await page.evaluate(`(() => {
      const {scrollHeight, scrollWidth} = document.documentElement
      const demo = document.querySelector(".window").getBoundingClientRect(), button = document.querySelector(".pause").getBoundingClientRect()
      return {over:scrollHeight > innerHeight || scrollWidth > innerWidth,shown:demo.width*demo.height/innerWidth/innerHeight,
        clear:button.top-demo.bottom > -.01 && button.right <= innerWidth && button.bottom <= innerHeight,size:Math.min(button.width,button.height)}
    })()`)
    if (over || shown < .2 || !clear || size < 24) wrong.push([width+"x"+height,over && "scrolls",shown.toFixed(2),clear,size])
  }
  assert.deepEqual(wrong,[])
}))
