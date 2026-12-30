import assert from "node:assert/strict"
import {readFileSync,readdirSync} from "node:fs"
import {describe,test} from "node:test"
import {desktop,options} from "./sidebar-page.mjs"

// Opens the window on a situation of the scripted daemon. `run` calls a function in the page.
async function open(t,scene,more = {}) {
  const {width = 1100,height = 760,...rest} = more
  const page = await desktop(t,width,height,true,{scene,...rest})
  const run = (act,...args) => page.evaluate("("+act+")("+args.map(arg => JSON.stringify(arg)).join(",")+")")
  await run(() => {
    window.shown = selector => Array.from(document.querySelectorAll(selector)).filter(node => node.checkVisibility()).map(node => node.innerText.replace(/\s+/g," ").trim())
    window.named = (label,root = document) => Array.from(root.querySelectorAll("button")).find(node => node.checkVisibility() && node.innerText.startsWith(label))
    window.sent = op => daemon.calls.filter(call => call.op === op)
    // The rows on the page as the daemon counts them: user messages and answers, in order.
    window.said = () => Array.from(document.querySelectorAll("#messages .user,#messages .assistant")).map(node => node.innerText.trim())
  })
  return {...page,run,text:selector => run(selector => shown(selector).join(" | "),selector),
    clean:async () => assert.deepEqual(await page.evaluate("errors"),[])}
}

if (process.env.NODE_TEST_CONTEXT) describe("One session",{concurrency:4},() => {
  // What the person sees after opening the window, by situation. `not` must be absent. `clock` starts at
  // that many seconds and counts on while the window is open.
  const situations = {
    first:{"#welcome":/What are we working on/,"nav":/^orchid$/,not:["#thinking","#blocked","#receipt","#messages *"]},
    working:{"#messages":/Take issue #2318.*Coder’s question.*own worktree/,"#operation":/Writing/,clock:["#elapsed",41],"#question":/up to 1 s/,"#tree":/Live tenant migration.*Waiting/,not:["#welcome","#blocked"]},
    rebooted:{"#messages":/Stopped after 1m 8s.*The daemon stopped during this turn\. The daemon restarted\. It interrupted 3 agents: w4, w5, w6\.$/,"#paused":/Waiting for your next message/,not:["#thinking","#blocked","#chat-error"]},
    foreign:{"#welcome":/What are/,"#blocked":/could not read the session.*30 more days\. Run \/restart$/,not:["#receipt","#chat-error"]},
    unreadable:{"#welcome":/What are/,"#receipt":/fern\.db was damaged.*fern\.db\.broken-1/,not:["#blocked","#chat-error"]},
    finished:{"#messages":/Everything is merged/,not:["#thinking","#blocked","#receipt","#question"]},
    stuck:{"#metrics":/No update from Claude Code for \d+m \d+s/,clock:["#metrics",64],"#replace":/^Restart Claude Code$/,"#escape":/stop/},
    stopped:{"#messages":/Exit code 137\. The next message starts a new process/,not:["#thinking","#blocked","#replace"]},
    lost:{"#blocked":/exits right after it starts.*Restart Claude Code Run \/restart$/,"#messages":/Take issue/},
    compacting:{"#messages":/Now write the runbook/,"#operation":/Compacting context/,"#metrics":/minute or two/},
    tidying:{"#receipt":/Compacting the context between turns/,not:["#thinking"]},
    queued:{"#outbox":/2 follow-ups Queued for the next reply.*changelog.*settings page/}
  }
  for (const [scene,{not = [],clock,...seen}] of Object.entries(situations)) test("The window opens on: "+scene,options,async t => {
    const {run,text,clean} = await open(t,scene)
    await run(() => until(() => shown("#tree .node").length > 0))
    for (const [selector,wanted] of Object.entries(seen)) assert.match(await text(selector),wanted,selector)
    if (clock) {
      const [selector,from] = clock
      const [shows,open] = await run(selector => [shown(selector).join(),performance.now()/1000],selector)
      const [,minutes = 0,seconds] = shows.match(/(?:(\d+)m )?(\d+)s/)
      const at = minutes*60+Number(seconds)
      assert.ok(at >= from && at <= from+open,shows+" after "+open+" s")
    }
    for (const selector of not) assert.equal(await text(selector),"",selector)
    assert.equal(await run(() => document.activeElement.id),"message")
    await clean()
  })

  test("An agent whose folder stays says why in its details",options,async t => {
    const {run,text} = await open(t,"cleaned")
    await run(() => until(() => $("all-done").checkVisibility() && !!daemon.tasks.size && $("all-done").innerText.startsWith("6")))
    await run(() => document.dispatchEvent(new CustomEvent("fern-show",{detail:"w5"})))
    assert.match(await text("#card"),/Worktree kept\. Uncommitted changes\./)
  })

  test("Every button of a handoff card shows in every window size, and a line says when the call goes on",options,async t => {
    const calls = {short:'{\n  "id": "abc"\n}',long:Array.from({length:60},(_,i) => "line "+i).join("\n")+"\nthe end"}
    // The pages of the default and the smallest window, without their title bar.
    await Promise.all([[1160,768],[580,448]].map(async ([width,height]) => {
      for (const crowded of [false,true]) {
        const {run,clean,send} = await open(t,crowded ? "working" : "finished",{width,height})
        const layout = () => run(() => ["#dock","#message","#requests"].map(id => {
          const {display,maxHeight} = getComputedStyle(document.querySelector(id))
          return [display,maxHeight]
        }))
        if (crowded) await run(async () => {
          await until(() => $("question").checkVisibility())
          chat("notice",{message:"Codex disconnected."})
          type("draft\n".repeat(12))
        })
        const usual = await layout()
        assert.deepEqual(usual[0],["block","none"],width+" before the first card")
        for (const [request,length,clients] of [[1,"short",["codex"]],[2,"short",["codex","claude","agy"]],[3,"long",["codex"]],[4,"long",["codex","claude","agy"]]]) {
          const seen = await run(async (request,clients,text) => {
            daemon.handoff({request,state:"ask",driver:"claude",clients,server:"linear",operation:"get_issue",resource:"Trail",
              arguments:text,repeat:false,routes:{codex:"Codex Astra 6.3 · xhigh",claude:"Claude Code Opus 5.6 · high",agy:"Antigravity Gemini 4 Neon · high"}})
            await frame()
            const call = document.querySelector(".handoffs .call"), composer = $("composer").getBoundingClientRect()
            const reached = node => [.1,.9].every(part => {
              const {left,top,width,height} = node.getBoundingClientRect()
              return document.elementFromPoint(left+width/2,top+height*part) === node
            })
            const seen = {buttons:Array.from(document.querySelectorAll(".handoffs button"),node => [node.innerText,reached(node)]),
              fits:call.scrollHeight <= call.clientHeight,line:shown(".handoffs .rest").join(),tab:call.tabIndex,read:call.clientHeight,
              talk:$("transcript").clientHeight,composer:composer.bottom <= innerHeight,whole:call.querySelector("pre").textContent === text}
            call.scrollTop = call.scrollHeight
            const {bottom} = call.lastChild.getBoundingClientRect()
            seen.end = bottom <= call.getBoundingClientRect().bottom+1
            daemon.handoff({request,state:"done",client:null,server:"linear",operation:"get_issue",status:"not_run",reason:"declined"})
            await frame()
            return seen
          },request,clients,calls[length])
          const at = [width,crowded ? "crowded" : "calm",length,clients.length].join(" ")
          const names = {codex:"Codex",claude:"Claude Code",agy:"Antigravity"}
          assert.deepEqual(seen.buttons,["Decline",...clients.map(client => "Allow "+names[client]+" once")].map(label => [label,true]),at)
          assert.equal(seen.line,seen.fits ? "" : "Scroll to read the rest of the call.",at)
          assert.equal(seen.tab,seen.fits ? -1 : 0,at)
          assert.ok(seen.read >= 36 && seen.talk >= 40 && seen.composer && seen.whole && seen.end,at+" "+JSON.stringify(seen))
          if (length === "long") assert.ok(!seen.fits,at)
          // The call of the report fits into the default window.
          if (width === 1160 && !crowded && length === "short" && clients.length === 1) assert.ok(seen.fits,at)
        }
        assert.deepEqual(await layout(),usual,width+" after the last answer")
        // An open card follows the size of the window.
        if (width === 1160 && !crowded) {
          const last = [6,"linear","get_issue"]
          await run((request,server,operation,text) => daemon.handoff({request,state:"ask",driver:"claude",clients:["codex"],server,operation,
            resource:"Trail",arguments:text,repeat:false,routes:{codex:"Codex Astra 6.3 · xhigh"}}),...last,calls.short)
          for (const [width,height,line,tab] of [[1160,768,"",-1],[580,448,"Scroll to read the rest of the call.",0],[1160,768,"",-1]]) {
            await send("Emulation.setDeviceMetricsOverride",{width,height,deviceScaleFactor:1,mobile:false})
            const seen = await run(async width => {
              await until(() => innerWidth === width)
              await frame()
              return [shown(".handoffs .rest").join(),document.querySelector(".handoffs .call").tabIndex]
            },width)
            assert.deepEqual(seen,[line,tab],width+" after a new size")
          }
          await run((request,server,operation) => daemon.handoff({request,state:"done",client:null,server,operation,status:"not_run",reason:"declined"}),...last)
        }
        // An approval has its own buttons to show, so little of the call stays in the smallest window.
        assert.ok(await run(async () => {
          chat("approval",{request:9,title:"Run a command?",command:"npm test"})
          daemon.handoff({request:5,state:"ask",driver:"claude",clients:["codex","claude","agy"],server:"linear",operation:"get_issue",
            resource:"Trail",arguments:"{}",repeat:false,routes:{codex:"a",claude:"b",agy:"c"}})
          await frame()
          return Array.from(document.querySelectorAll(".handoffs button")).every(node => {
            const {left,top,width,height} = node.getBoundingClientRect()
            return [.1,.9].every(part => document.elementFromPoint(left+width/2,top+height*part) === node)
          })
        }),width+" with an approval")
        await clean()
      }
    }))
  })

  test("A hidden field is never displayed, so WebKit gives it no Tab stop",options,async t => {
    const {run} = await open(t,"finished")
    // Chromium hides these fields whatever the page says, so the computed style is always none here. Ask Fern's own rules.
    const ui = new URL("../ui/",import.meta.url)
    const styles = readdirSync(ui).filter(file => file.endsWith(".css")).map(file => readFileSync(new URL(file,ui),"utf8"))
    const fields = await run(styles => {
      const parsed = styles.map(text => { const sheet = new CSSStyleSheet(); sheet.replaceSync(text); return Array.from(sheet.cssRules) })
      const rules = parsed.flat().filter(rule => rule.style?.display)
      return Array.from(document.querySelectorAll("input[type=hidden]"),node => {
        const own = rules.filter(rule => node.matches(rule.selectorText)), last = own.filter(rule => rule.style.getPropertyPriority("display"))
        return [node.id,own.some(rule => rule.style.display === "block"),last.map(rule => rule.style.display).join()]
      })
    },styles)
    assert.deepEqual(fields,[["chat-driver",true,"none"]])
  })

  test("A handoff keeps its card and then its result, once, until the person sends or dismisses it",options,async t => {
    const {run,text,clean} = await open(t,"long")
    const again = () => run(() => { daemon.drop(); daemon.back() })
    const ask = request => run(request => daemon.handoff({request,state:"ask",driver:"claude",clients:["codex"],server:"linear",
      operation:"create_issue",resource:"Trail",arguments:"{}",repeat:false,routes:{codex:"Codex asks first"}}),request)
    // A card that just appeared takes no click.
    const press = (label,op = "handoff") => run((label,op) => { const {length} = sent(op); return until(() => { named(label)?.click(); return sent(op).length > length }) },label,op)
    const results = () => run(() => shown(".handoff-result pre"))
    await ask(1)
    await press("Allow Codex once")
    await again()
    assert.match(await text("#handoffs"),/^Checking what Codex can reach… linear · create_issue Stop$/)
    await press("Stop")
    const stopped = "Handoff update from Fern: The handoff was stopped before linear · create_issue ran."
    assert.deepEqual(await results(),[stopped])
    await again()
    assert.deepEqual(await results(),[stopped])
    // Older rows arrive above it.
    await run(() => until(() => {
      $("transcript").dispatchEvent(new WheelEvent("wheel",{deltaY:-300}))
      $("transcript").scrollTop = 0
      return sent("page").length
    }))
    assert.deepEqual(await results(),[stopped])

    await ask(2)
    await press("Decline")
    assert.equal((await results()).length,2)
    await press("Send update to Claude Code","send")
    await run(() => until(() => named("Added to this conversation")))
    await press("Dismiss")
    await run(() => until(() => shown(".handoff-result").length === 1))
    await again()
    assert.deepEqual(await results(),[])
    assert.equal(await run(stopped => said().filter(text => text === stopped).length,stopped),1)
    await clean()
  })

  test("Older rows arrive above without moving what the person reads, each once and in order",options,async t => {
    const {run,clean,hold} = await open(t,"long")
    assert.ok(await run(() => until(() => document.querySelectorAll("#messages .user").length > 20)))
    // The page takes a scroll for the person's only within half a second of the wheel.
    await hold()
    assert.equal(await run(() => $("transcript").scrollTop+$("transcript").clientHeight >= $("transcript").scrollHeight-1),true)
    assert.equal(await run(() => sent("page").length),0)
    const moved = await run(async () => {
      const log = $("transcript"), jumps = []
      while (document.querySelectorAll("#messages .user").length < daemon.rows.filter(row => row.type === "turn").length) {
        const count = document.querySelectorAll("#messages .user").length
        log.dispatchEvent(new WheelEvent("wheel",{deltaY:-300}))
        log.scrollTop = Math.min(log.scrollTop,900)
        await new Promise(requestAnimationFrame)
        const seen = document.elementFromPoint(600,300).closest("#messages > *,.past > *"), top = seen.getBoundingClientRect().top
        await until(() => document.querySelectorAll("#messages .user").length > count)
        jumps.push(Math.abs(seen.getBoundingClientRect().top-top))
      }
      return Math.max(...jumps)
    })
    assert.ok(moved <= 1,moved+" px")
    assert.deepEqual(await run(() => Array.from(document.querySelectorAll("#messages .user"),node => +node.innerText.match(/\d+/)[0]).every((n,i) => n === i)),true)
    const {pages,befores} = await run(() => ({pages:sent("page").length,befores:new Set(sent("page").map(call => call.before)).size}))
    assert.ok(pages > 3)
    assert.equal(befores,pages)
    await clean()
  })

  // Each row does one thing while a reply arrives. `ends` is whether following ends with it.
  test("Only the person ends following, and then nothing else moves the page",options,async t => {
    const page = await open(t,"long"), {run,clean} = page
    await run(() => until(() => document.querySelectorAll("#messages .user").length > 20))
    // For half a second the page takes what moves it for the person's own doing. That time stands still here.
    await page.hold()
    const wheel = deltaY => page.send("Input.dispatchMouseEvent",{type:"mouseWheel",x:700,y:300,deltaX:0,deltaY})
    const key = async (key,windowsVirtualKeyCode,modifiers = 0) => {
      if (key !== "Tab") await run(() => $("transcript").focus({preventScroll:true}))
      for (const type of ["keyDown","keyUp"]) await page.send("Input.dispatchKeyEvent",{type,key,windowsVirtualKeyCode,modifiers,...key === " " && {text:key}})
    }
    const resize = (width,height) => page.send("Emulation.setDeviceMetricsOverride",{width,height,deviceScaleFactor:1,mobile:false})
    // The browser itself moves the page: back to an old position, or up because the content got shorter.
    const back = () => run(async () => { $("transcript").scrollTop -= 200; await frame() })
    const shrink = () => run(async () => {
      const last = $("messages").lastElementChild
      last.style.display = "none"; await frame(); last.style.display = ""
    })
    const dock = height => run(async height => { $("dock").style.paddingTop = height; await frame() },height)
    const rows = [
      ["wheel",true,() => wheel(-300)],
      ["Page Up",true,() => key("PageUp",33)],
      ["Home",true,() => key("Home",36)],
      ["arrow keys",true,async () => { for (let i = 0; i < 4; i++) await key("ArrowUp",38) }],
      ["Shift and Space",true,() => key(" ",32,8)],
      ["key right before a stall",true,() => run(async () => {
        const log = $("transcript")
        log.dispatchEvent(new KeyboardEvent("keydown",{key:"PageUp",bubbles:true})); log.scrollTop -= 300
        await pass(700)
      })],
      ["scroll bar",true,() => run(async () => {
        const log = $("transcript"), point = type => log.dispatchEvent(new PointerEvent(type,{bubbles:true,buttons:+(type === "pointerdown")}))
        point("pointerdown"); log.scrollTop -= 300; await frame(); point("pointerup")
      })],
      ["touch",true,() => run(async () => { $("transcript").dispatchEvent(new Event("touchmove")); $("transcript").scrollTop -= 300; await frame() })],
      ["Tab further up",true,async () => {
        await run(() => Array.from(document.querySelectorAll("#messages .turn-end button")).at(-6).focus({preventScroll:true}))
        await key("Tab",9)
      }],
      // It selects the match and shows it. Headless Chromium has no window.find.
      ["find in page",true,() => run(() => {
        const match = Array.from(document.querySelectorAll("#messages .user")).at(-6)
        getSelection().selectAllChildren(match); match.scrollIntoView()
      })],
      ["summary",true,() => run(async () => { Array.from(document.querySelectorAll("#messages summary")).at(-4).click(); await frame() })],
      ["wheel down",false,() => wheel(300)],
      ["click on a message",false,async () => {
        for (const type of ["mousePressed","mouseReleased"]) await page.send("Input.dispatchMouseEvent",{type,x:700,y:300,button:"left",clickCount:1})
      }],
      ["old position",false,back],
      ["shorter content",false,shrink],
      ["bar above the composer",false,async () => { await dock("120px"); await dock("") }],
      ["composer",false,() => run(async () => { type("Line\n".repeat(5)); await frame(); type(""); await frame() })],
      ["window",false,async () => { await resize(900,500); await resize(1100,760) }],
      ["sidebar",false,() => run(async () => { for (let i = 0; i < 2; i++) { $("sidebar-toggle").click(); await frame() } })]
    ]
    const grow = () => run(async () => { for (let i = 0; i < 3; i++) { daemon.delta("live","Another line of the reply.\n\n".repeat(4)); await frame() } })
    const at = () => run(() => ({gap:Math.round($("transcript").scrollHeight-$("transcript").clientHeight-$("transcript").scrollTop),
      seen:Array.from(document.querySelectorAll("#messages .user")).at(-20).getBoundingClientRect().top,follows:$("latest").hidden}))
    // The wheel and a key scroll over several frames.
    const moved = async () => {
      await page.until('!document.getElementById("latest").hidden')
      await run(async () => { for (let top; top !== $("transcript").scrollTop;) { top = $("transcript").scrollTop; await frame(); await frame() } })
    }
    await run(async () => { daemon.begin({id:"live",text:"Go on"}); await frame() })
    await grow()
    for (const [name,ends,act] of rows) {
      await run(async () => { $("latest").click(); await frame() })
      assert.deepEqual(await at().then(({gap,follows}) => [gap,follows]),[0,true],name)
      await act()
      if (ends) await moved()
      const before = await at()
      await grow()
      const after = await at()
      if (ends) assert.deepEqual([after.follows,after.seen],[false,before.seen],name)
      else assert.deepEqual([after.follows,after.gap],[true,0],name)
    }
    // Someone who reads further up stays there whatever else happens.
    await run(async () => { $("latest").click(); await frame() })
    await wheel(-300)
    await moved()
    await page.pass(600)
    const {seen} = await at()
    for (const [name,act] of [["shorter content",shrink],["bar above the composer",async () => { await dock("120px"); await dock("") }],["text",grow]]) {
      await act(); await grow()
      assert.deepEqual(await at().then(({seen,follows}) => [seen,follows]),[seen,false],name)
    }
    // Back at the end, following starts again.
    await wheel(100000)
    await page.until('document.getElementById("latest").hidden')
    // A small turn of the wheel holds the text back only for a moment.
    await run(async () => { $("latest").click(); await frame() })
    await wheel(-30)
    await page.until('(log => log.scrollHeight-log.clientHeight-log.scrollTop > 1)(document.getElementById("transcript"))')
    await grow()
    assert.ok(await at().then(({gap,follows}) => gap > 1 && follows))
    await page.pass(500)
    // The page looks again every quarter of a second.
    await page.pass(250)
    assert.equal(await at().then(({gap}) => gap),0)
    await clean()
  })

  test("After an interruption the page equals what the daemon holds, no row twice or missing",options,async t => {
    const {run,text,clean} = await open(t,"queued")
    await run(async () => {
      type("Typed while")
      daemon.store({type:"item",item:{id:"cmd",role:"activity",kind:"commandExecution",text:"cargo test",status:"inProgress"}})
      daemon.drop()
      await frame()
    })
    assert.match(await text("#receipt"),/Lost the connection to the daemon\. Reconnecting/)
    // The daemon goes on without the window.
    await run(async () => {
      daemon.store({type:"item",item:{id:"cmd",role:"activity",kind:"commandExecution",text:"cargo test",status:"completed"}})
      daemon.delta("a3"," The migration is next.")
      type("Typed while offline")
      daemon.items.pop()
      daemon.back()
      await frame()
    })
    const {rows,page} = await run(() => ({page:said(),rows:daemon.rows.filter(({type,item,from}) => type === "item" && item.role === "assistant" || type === "turn" && from === "user").length}))
    assert.equal(page.length,rows)
    assert.equal(page.filter(text => /own worktree\. The migration is next\.$/.test(text)).length,1)
    assert.equal(await run(() => document.querySelectorAll("#messages .tool").length),3)
    assert.equal(await text("#receipt"),"")
    assert.match(await text("#outbox"),/^1 follow-up /)
    // The text in the window is newer than the draft the daemon kept.
    assert.equal(await run(() => $("message").value),"Typed while offline")
    assert.equal(await run(() => daemon.draft),"Typed while offline")
    await clean()
  })

  test("A message without an answer goes out again with the same id and stays one message",options,async t => {
    const {run,clean} = await open(t,"finished")
    await run(async () => {
      // The daemon takes the message and dies before it answers or shows it.
      const invoke = daemon.invoke
      daemon.invoke = async function(name,args) {
        if (args?.body?.op !== "send") return invoke.call(this,name,args)
        this.calls.push(args.body)
        daemon.invoke = invoke
        daemon.drop()
        daemon.handle(structuredClone(args.body))
        throw fault("offline","The daemon did not answer.")
      }
      await send("Write the runbook")
    })
    assert.deepEqual(await run(() => [$("message").value,$("message").readOnly]),["Write the runbook",true])
    await run(async () => { daemon.back(); await until(() => !$("message").readOnly) })
    const {ids,copies,left} = await run(() => ({ids:sent("send").map(({id}) => id),copies:said().filter(text => text === "Write the runbook").length,left:$("message").value}))
    assert.equal(ids.length,2)
    assert.equal(new Set(ids).size,1)
    assert.equal(copies,1)
    assert.equal(left,"")
    await clean()
  })

  test("A message without an answer comes back while the connection holds, and still is one message",options,async t => {
    const {run,text,clean} = await open(t,"finished")
    const state = () => run(() => [$("message").value,$("message").readOnly])
    // `takes` is whether the daemon has the message although nobody hears of it.
    const lost = takes => run(async takes => {
      const {invoke} = daemon
      daemon.invoke = function(name,args) {
        if (args?.body?.op !== "send") return invoke.call(this,name,args)
        this.calls.push(args.body)
        daemon.invoke = invoke
        if (takes) window.late = () => daemon.handle(structuredClone(args.body))
        throw fault("offline","The daemon did not answer.")
      }
      await send("Write the runbook")
      await until(() => !$("message").readOnly)
    },takes)
    await lost(false)
    assert.deepEqual(await state(),["Write the runbook",false])
    assert.equal(await text("#chat-error"),"The daemon did not answer.")
    await run(async () => { $("composer").requestSubmit(); await until(() => said().at(-1) === "Write the runbook") })
    assert.equal(await run(() => new Set(sent("send").map(({id}) => id)).size),1)
    assert.deepEqual(await state(),["",false])
    // It turns up later, so the text in the box is no longer to be sent.
    await run(() => daemon.finish())
    await lost(true)
    await run(async () => { late(); await frame() })
    assert.deepEqual(await state(),["",false])
    assert.equal(await text("#chat-error"),"")
    await clean()
  })

  test("Without a sign-in there is one button, which says how each try ended",options,async t => {
    const {run,text,clean} = await open(t,"outside")
    const view = () => run(async () => {
      await frame()
      return [shown("#welcome h2,#sign-in [role=status],#sign-in > button").filter(Boolean).join(" | "),
        $("composer").checkVisibility(),document.activeElement.id]
    })
    assert.deepEqual(await view(),["Sign in to start | Continue with Google",false,"sign-in-go"])
    assert.match(await text("#sign-in small"),/^Google sends Fern your email address\. For people of 16 or older\. Privacy$/)
    for (const end of ["The sign-in was cancelled.","No sign-in arrived within 5 minutes.",
      "Could not reach the sign-in server. Check your connection."]) {
      await run(() => $("sign-in-go").click())
      assert.deepEqual(await view(),["Sign in to start | Continue in your browser. | Cancel",false,"sign-in-cancel"])
      await run(end => /cancelled/.test(end) ? $("sign-in-cancel").click() : daemon.arrive(end),end)
      assert.deepEqual(await view(),["Sign in to start | "+end+" | Try again",false,"sign-in-go"])
    }
    await run(() => { $("sign-in-go").click(); daemon.arrive() })
    assert.deepEqual(await view(),["What are we working on?",true,"message"])
    await clean()
  })

  test("A message after the sign-in ended keeps its text until the next one",options,async t => {
    const {run,text} = await open(t,"finished")
    await run(async () => {
      daemon.signedOut = true
      daemon.refuse.send = fault("signed_out","Sign in with Google first.")
      await send("Ship it")
      await until(() => $("sign-in-go").checkVisibility())
    })
    assert.equal(await text("#chat-error"),"")
    assert.match(await text("#messages"),/Everything is merged/)
    await run(async () => {
      daemon.refuse = {}
      $("sign-in-go").click()
      daemon.arrive()
      await until(() => $("composer").checkVisibility())
      $("composer").requestSubmit()
      await until(() => said().includes("Ship it"))
    })
    assert.equal(await run(() => $("message").value),"")
  })

  test("A refused message stays in the composer with the reason",options,async t => {
    const {run,text} = await open(t,"queued")
    await run(async () => {
      daemon.refuse.send = fault("full","32 messages already wait.")
      await send("One more")
    })
    assert.equal(await text("#chat-error"),"32 messages already wait.")
    assert.deepEqual(await run(() => [$("message").value,$("message").readOnly]),["One more",false])
  })

  test("A turn the client never took gives its text back, unless something newer is there",options,async t => {
    const {run} = await open(t,"finished")
    for (const [typed,left] of [["","Try this"],["Newer","Newer"]]) {
      assert.equal(await run(async typed => {
        type("")
        await send("Try this")
        type(typed)
        daemon.finish("failed",{accepted:false,message:"Claude Code did not start."})
        await frame()
        return $("message").value
      },typed),left)
    }
  })

  test("The draft reaches the daemon without a key for each letter, and at once when the window hides",options,async t => {
    const {run} = await open(t,"finished")
    await run(async () => {
      for (const text of ["C","Ch","Che","Check"]) type(text)
      await until(() => daemon.draft === "Check")
    })
    assert.equal(await run(() => sent("draft").length),1)
    assert.equal(await run(() => { type("Check it"); dispatchEvent(new Event("pagehide")); return daemon.draft }),"Check it")
  })

  test("An older draft never replaces a newer one, not even across /restart",options,async t => {
    const {run,clean} = await open(t,"finished")
    // The daemon gets each draft only when the test lets go of it.
    await run(() => {
      const invoke = daemon.invoke
      window.held = []
      daemon.invoke = function(name,args) {
        if (args?.body?.op !== "draft") return invoke.call(this,name,args)
        return new Promise(done => held.push(() => done(invoke.call(this,name,args))))
      }
      type("First"); document.dispatchEvent(new Event("visibilitychange")); dispatchEvent(new Event("pagehide"))
      type("Second"); dispatchEvent(new Event("pagehide"))
    })
    assert.equal(await run(async () => { held.reverse().forEach(send => send()); held.length = 0; await frame(); return daemon.draft }),"Second")
    // Back to a text that was saved once, while another one is on its way.
    assert.equal(await run(async () => {
      for (const text of ["Third","Second"]) { type(text); dispatchEvent(new Event("pagehide")) }
      held.splice(0).forEach(send => send())
      await frame()
      return daemon.draft
    }),"Second")
    // /restart waits for the last draft. What is typed until the new session opens is newer still.
    const before = await run(async () => {
      type("Fourth"); dispatchEvent(new Event("pagehide"))
      await send("/restart")
      type("Fifth")
      return sent("restart").length
    })
    assert.equal(before,0)
    assert.deepEqual(await run(async () => {
      const {run} = daemon
      held.splice(0).reverse().forEach(send => send())
      await until(() => daemon.run !== run && held.length)
      held.splice(0).forEach(send => send())
      await frame()
      return [$("message").value,daemon.draft]
    }),["Fifth","Fifth"])
    await clean()
  })

  test("Enter during a turn waits in the daemon, Command Enter interrupts, and the list can be changed",options,async t => {
    const {run,text,clean} = await open(t,"queued")
    const list = () => run(() => Array.from(document.querySelectorAll("#outbox li p"),node => node.textContent))
    await run(() => send("Third"))
    assert.deepEqual(await list(),["Then update the changelog.","And add the new flag to the settings page.","Third"])
    const act = (label,n) => run(async (label,n) => { named(label,document.querySelectorAll("#outbox li")[n]).click(); await frame() },label,n)
    await act("Remove",1)
    assert.deepEqual(await list(),["Then update the changelog.","Third"])
    await act("Edit",0)
    assert.match(await text("#outbox"),/Waiting for your edit/)
    // An input method commits with Enter too.
    await run(async () => {
      const field = $("outbox").querySelector("textarea:not([hidden])")
      field.value = "Update the changelog and the docs."
      field.oninput()
      field.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",keyCode:229,bubbles:true,cancelable:true}))
      await frame()
    })
    assert.equal(await run(() => sent("edit").length),1)
    await run(async () => { keypress($("outbox").querySelector("textarea:not([hidden])"),"Enter"); await frame() })
    assert.deepEqual(await list(),["Update the changelog and the docs.","Third"])
    assert.ok(await run(() => $("outbox").contains(document.activeElement)))
    // Escape in an open editor closes it and does not stop the turn.
    await act("Edit",1)
    await run(async () => { keypress($("outbox").querySelector("textarea:not([hidden])"),"Escape"); await frame() })
    assert.equal(await run(() => sent("stop").length),0)
    await run(async () => {
      type("Do this first")
      keypress($("message"),"Enter",true)
      await until(() => said().at(-1) === "Do this first")
    })
    assert.equal(await run(() => sent("send").at(-1).now),true)
    assert.deepEqual(await list(),["Update the changelog and the docs.","Third"])
    await clean()
  })

  test("Every follow-up in an editor waits, and what was typed there is never lost",options,async t => {
    const {run,clean} = await open(t,"queued")
    const write = (n,text) => run(async (n,text) => {
      const row = document.querySelectorAll("#outbox li")[n]
      named("Edit",row)?.click()
      await frame()
      const field = row.querySelector("textarea")
      field.value = text
      field.oninput()
    },n,text)
    await write(0,"Do not update the changelog.")
    await write(1,"Skip the settings page.")
    await run(async () => { named("Save",document.querySelectorAll("#outbox li")[1]).click(); await frame(); daemon.finish(); await frame() })
    assert.deepEqual(await run(() => daemon.items.map(({text}) => text)),["Then update the changelog.","Skip the settings page."])
    // It can still leave under the editor, for example while the connection is gone.
    await run(async () => {
      type("Half a thought")
      daemon.drop()
      daemon.editing.clear()
      daemon.next()
      daemon.back()
      await frame()
    })
    assert.equal(await run(() => $("message").value),"Half a thought\n\nDo not update the changelog.")
    await clean()
  })

  test("Stop pauses what waited, and Resume sends it in order",options,async t => {
    const {run,text} = await open(t,"queued")
    await run(async () => {
      // A held key stops only once.
      for (const repeat of [false,true]) $("message").dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",repeat,bubbles:true,cancelable:true}))
      await until(() => $("thinking").hidden)
    })
    assert.equal(await run(() => sent("stop").length),1)
    assert.match(await text("#outbox"),/^2 follow-ups Paused after you stopped the response Resume/)
    await run(async () => { named("Resume").click(); await until(() => said().at(-1) === "Then update the changelog.") })
    assert.match(await text("#outbox"),/^1 follow-up Queued/)
    await run(async () => {
      daemon.items[0].status = "unconfirmed"
      daemon.waiting("unconfirmed")
      await frame()
      named("Send again").click()
      await frame()
    })
    assert.equal(await run(() => sent("again").length),1)
  })

  test("Stop waits for a compaction, a second Stop does not, and a failed Stop returns to the turn",options,async t => {
    const {run,text} = await open(t,"compacting")
    await run(async () => { $("escape").click(); await frame() })
    assert.match(await text("#operation"),/Stopping once the context is compacted/)
    assert.match(await text("#metrics"),/Stop again to interrupt now/)
    await run(async () => { $("escape").click(); await until(() => $("thinking").hidden) })
    assert.equal(await run(() => sent("stop").length),2)
    // The client never got this message.
    assert.equal(await run(() => $("message").value),"Now write the runbook for a production cutover.")
    await run(async () => {
      await send("Again")
      daemon.refuse.stop = fault("gone","The turn has ended.")
      $("escape").click()
      await frame()
    })
    assert.equal(await text("#chat-error"),"")
    await run(async () => {
      delete daemon.refuse.stop
      daemon.handle = () => ({})
      $("escape").click()
      chat("notice",{message:"Claude Code did not stop.",stopping:false})
      await frame()
    })
    assert.match(await text("#operation"),/Working/)
    assert.equal(await text("#chat-error"),"Claude Code did not stop.")
  })

  test("Approvals and questions come back with the window and go when they are answered elsewhere",options,async t => {
    const {run,text} = await open(t,"working",{before:daemon => {
      daemon.request({type:"approval",request:1,kind:"command",command:"cargo build",path:"/project"})
      daemon.request({type:"approval",request:2,kind:"command",command:"cargo test",path:"/project"})
      daemon.grants = [{text:"cargo fmt",scope:"Until you run /restart."}]
    }})
    assert.match(await text("#prompt-box"),/cargo build/)
    assert.match(await text("#operation"),/Waiting for your answer/)
    assert.equal(await run(() => $("grants").textContent),"cargo fmtUntil you run /restart.")
    // Escape belongs to the approval now, so only a click stops the turn.
    assert.equal(await text("#escape"),"stop")
    await run(async () => { keypress($("message"),"Escape"); await frame() })
    assert.equal(await run(() => sent("stop").length),0)
    await run(async () => { daemon.drop(); daemon.back(); await frame(); daemon.resolve(1); await frame() })
    assert.match(await text("#prompt-box"),/cargo test/)
    await run(async () => {
      await until(() => { named("Allow once")?.click(); return $("prompt-box").hidden })
    })
    assert.deepEqual(await run(() => sent("answer").map(({request,allow,choice}) => [request,allow,choice])),[[2,true,"once"]])
    await run(async () => {
      chat("questions",{request:3,claude:true,questions:[{id:"unit",question:"Which unit?",options:[{label:"Miles"}]}]})
      document.querySelector(".claude-questions input").checked = true
      named("Reply",$("messages")).click()
      await frame()
    })
    assert.deepEqual(await run(() => (({allow,answers}) => [allow,answers])(sent("answer").at(-1))),[true,{unit:"Miles"}])
  })

  test("/restart starts an empty session at once, and /re only completes it",options,async t => {
    const {run,text,clean} = await open(t,"kept")
    await run(async () => { type("/re"); keypress($("message"),"Enter"); await frame() })
    assert.deepEqual(await run(() => [$("message").value,sent("restart").length]),["/restart",0])
    const before = await run(() => daemon.run)
    await run(async () => { keypress($("message"),"Enter"); await frame() })
    assert.notEqual(await run(() => calls.findLast(({name}) => name === "follow").args.run),before)
    assert.equal(await text("#messages"),"")
    assert.match(await text("#welcome"),/What are we working on/)
    await run(() => until(() => !$("receipt").hidden))
    assert.equal(await text("#receipt"),"Removed 5 worktrees, kept the branches. Kept 1 worktree. w5: Uncommitted changes.")
    assert.equal(await run(() => $("message").value),"")
    assert.equal(await run(() => $("folder").disabled),false)
    // The history of the composer belongs to the session as well.
    await run(async () => { keypress($("message"),"ArrowUp"); await send("Next") })
    assert.deepEqual(await run(() => said()),["Next"])
    assert.equal(await run(() => $("folder").disabled),true)
    await clean()
  })

  test("Text in the composer moves to the new session",options,async t => {
    const {run,text,clean} = await open(t,"lost")
    await run(async () => { daemon.tasks.clear(); type("Not sent yet"); named("Run /restart").click(); await frame() })
    assert.equal(await text("#messages"),"")
    assert.equal(await run(() => $("message").value),"Not sent yet")
    await clean()
  })

  test("A refused /restart changes nothing, names what is in the way and opens it",options,async t => {
    const {run,text,clean} = await open(t,"refused")
    const before = await run(() => said())
    await run(() => send("/restart"))
    assert.equal(await text("#blocked"),"Finish or cancel these first. Live tenant migration waiting for an answer "+
      "Regional object storage and presigned URLs working Background jobs, webhooks, exports working Settings UI and audit log queued")
    assert.equal(await run(() => $("blocked").getAttribute("role")),"alert")
    assert.deepEqual(await run(() => said()),before)
    for (const [label,id] of [["Regional","w5"],["Settings","t8"]]) {
      await run(async label => { named(label,$("blocked")).click(); await frame() },label)
      assert.match(await text("#card"),new RegExp(id))
    }
    await run(async () => { type("Go on"); await frame() })
    assert.equal(await text("#blocked"),"")
    await run(async () => {
      daemon.tasks.clear()
      await send("Go on")
      await send("/restart")
    })
    assert.equal(await text("#blocked"),"A turn is running. Stop it first.")
    await run(async () => { await send("And then"); chat("done",{status:"interrupted"}); await send("/restart") })
    assert.equal(await text("#blocked"),"1 message waits. Send or remove it first.")
    await clean()
  })

  test("Restart Claude Code replaces the process, keeps the agents and allows the next message",options,async t => {
    for (const [scene,button] of [["stuck","replace"],["lost","blocked"]]) {
      const {run,text} = await open(t,scene)
      await run(async button => { named("Restart Claude Code",$(button).parentElement).click(); await until(() => $("thinking").hidden) },button)
      assert.equal(await run(() => sent("replace").length),1,scene)
      assert.match(await text("#messages"),/Claude Code was stopped\. .* Agents keep running\.$/)
      assert.match(await text("#tree"),/Live tenant migration.*In progress/)
      assert.equal(await text("#blocked"),"")
      await run(() => send("Go on"))
      assert.equal(await run(() => said().at(-1)),"Go on")
    }
  })

  test("The list of MCP servers belongs to the running client process",options,async t => {
    const {run} = await open(t,"finished")
    const listed = () => run(() => /linear/.test($("connections").textContent))
    assert.equal(await listed(),true)
    await run(async () => { daemon.drop(); daemon.back(); await frame() })
    assert.equal(await listed(),true)
    // Until the new process reports, there is nothing to list. A refusal leaves the old process running.
    for (const [refusal,left] of [[["busy","Finish the turn first."],true],[null,false]]) {
      await run(async refusal => {
        daemon.refuse.replace = refusal && fault(...refusal)
        $("replace").click()
        await frame()
      },refusal)
      assert.equal(await listed(),left)
    }
    await run(async () => { await send("Next"); chat("done",{status:"completed"}); await frame() })
    assert.equal(await listed(),true)
    await run(() => send("/restart"))
    assert.equal(await listed(),false)
    for (const [model,client] of [["gpt-6-luna","codex"],["claude-opus-5-6","claude"]]) {
      await run(async model => { $("model").value = model; $("model").onchange(); await frame(); await send("Hello") },model)
      assert.equal(await run(() => daemon.running),client)
      assert.equal(await listed(),true)
      await run(async () => { chat("done",{status:"completed"}); await send("/restart") })
      assert.equal(await listed(),false)
    }
    await run(async () => { daemon.running = "claude"; daemon.tools(); chat("route",{driver:"claude",model:"claude-opus-5-6",effort:"high",workspace:"/other"}); await frame() })
    assert.equal(await listed(),false)
  })

  test("A window that cannot open says why and can try again, and one that waits says for what",options,async t => {
    const {run,text,clean} = await open(t,"working",{before:(daemon,fault) => { daemon.refuse.open = fault("offline","The Fern daemon did not start.") }})
    assert.equal(await text("#blocked"),"The Fern daemon did not start. Try again")
    await run(async () => {
      daemon.refuse = {}
      daemon.busy = true
      named("Try again").click()
      await until(() => !$("receipt").hidden)
    })
    assert.match(await text("#receipt"),/The previous daemon still runs agents, so this window connects when they finish\.$/)
    assert.equal(await text("#blocked"),"")
    // Nothing can be sent before the session is there, and nothing typed is lost.
    await run(async () => { await send("Early"); daemon.busy = false; daemon.show(); await frame() })
    assert.deepEqual(await run(() => [$("message").value,sent("send").length]),["Early",0])
    assert.match(await text("#messages"),/Take issue/)
    assert.equal(await text("#receipt"),"")
    await clean()
  })

  test("A stopped Fern starts again only when the person asks, and a message asks too",options,async t => {
    const {run,text,clean} = await open(t,"finished")
    const opened = () => run(() => calls.filter(({name}) => name === "session_open").length)
    const asks = {
      "Try again":() => named("Try again").click(),
      "a second launch":() => events["launched-again"]({payload:null}),
      "a message":() => $("composer").requestSubmit()
    }
    for (const [index,[name,ask]] of Object.entries(asks).entries()) {
      await run(async () => {
        daemon.drop()
        events["session-event"]({payload:{type:"trouble",message:"Fern is stopped.",offer:[]}})
        type("Go on")
        await frame()
      })
      assert.equal(await text("#blocked"),"Fern is stopped. Try again",name)
      assert.equal(await text("#receipt"),"",name)
      assert.equal(await opened(),index+1,name)
      await run("async () => { daemon.down = false; ("+ask+")(); await frame() }")
      assert.equal(await opened(),index+2,name)
      assert.equal(await text("#blocked"),"",name)
      assert.deepEqual(await run(() => sent("send").map(({text}) => text)),name === "a message" ? ["Go on"] : [],name)
    }
    assert.equal(await run(() => $("message").value),"")
    await clean()
  })

  // The first start after the update. The old records stay for whoever goes back to the last version.
  const thread = "00000000-0000-4000-a000-000000000001", run = "r"+"b".repeat(32)
  const stored = {"fern.threads.v1":[{thread,run,workspace:"/old",driver:"claude",model:"claude-opus-5-6",effort:"high"},{thread:"older",run,workspace:"/older"}],
    "fern.lead.v1":[{run:"other",seq:1},{run,seq:40,gaps:[38],answered:[12]}],"fern.followups.v1":[],"fern.defaultRoute.v1":{model:"claude-sonnet-5-6",effort:"high",revised:true}}
  for (const [name,scene,refusal,again,opened] of [
    ["taken over","first",null,0,true],
    ["not needed, the session has messages","finished",null,0,true],
    ["refused, so the next start tries again","first",["store","The session store is read only."],1,true],
    ["unanswered","first",["offline","The Fern daemon did not start."],1,false]
  ]) test("The newest saved chat is "+name,options,async t => {
    const page = await open(t,scene,{stored,before:"(daemon,fault) => { const refusal = "+JSON.stringify(refusal)+"; if (refusal) daemon.refuse.adopt = fault(...refusal) }"})
    const state = await page.run(() => ({adopt:sent("adopt"),opened:calls.some(({name}) => name === "session_open"),
      kept:Object.fromEntries(Object.entries(localStorage).filter(([,value]) => /^[[{]/.test(value)).map(([key,value]) => [key,JSON.parse(value)]))}))
    assert.deepEqual(state.adopt,[{op:"adopt",run,thread,workspace:"/old",driver:"claude",model:"claude-opus-5-6",effort:"high",read:{seq:40,gaps:[38],answered:[12]}}])
    for (const [key,value] of Object.entries(stored)) assert.deepEqual(state.kept[key],value,key)
    assert.equal(state.opened,opened)
    // The old chat keeps its own model, client and folder.
    if (name === "taken over") {
      assert.match(await page.text("#messages"),/^This session continues your last chat/)
      assert.equal(await page.text("#welcome"),"")
      assert.deepEqual(await page.run(() => [$("model").value,$("folder").disabled,sent("route").length]),["claude-opus-5-6",true,0])
    }
    await page.clean()
    // The session is empty again, as after /restart.
    const next = await open(t,"first",{stored:state.kept})
    assert.equal(await next.run(() => sent("adopt").length),again)
    await next.clean()
  })

  test("An empty session starts with the model the person chose before, a running one keeps its own",options,async t => {
    for (const [scene,model,revised,wanted] of [["first","claude-sonnet-5-6",true,"claude-sonnet-5-6"],["first","claude-sonnet-5-6",false,"claude-opus-5-6"],["finished","claude-sonnet-5-6",true,"claude-opus-5-6"]]) {
      const {run,clean} = await open(t,scene,{stored:{"fern.defaultRoute.v1":{model,effort:"high",revised}}})
      const seen = () => run(async () => { await frame(); return [$("model").value,daemon.model,JSON.parse(localStorage.getItem("fern.defaultRoute.v1")).model] })
      assert.deepEqual(await seen(),[wanted,wanted,model],scene)
      await clean()
      const taken = await run(() => JSON.parse(localStorage.getItem("fern.adopted.v1")))
      const next = await open(t,"first",{stored:{"fern.defaultRoute.v1":{model,effort:"high",revised},"fern.adopted.v1":taken}})
      assert.equal(await next.run(async () => { await frame(); return sent("route").length }),0)
    }
  })

  test("Settings change the model between turns and the folder only while the session is empty",options,async t => {
    const {run,text} = await open(t,"first")
    const pick = model => run(async model => { $("model").value = model; $("model").onchange(); await frame(); return [daemon.model,daemon.driver,$("model").value] },model)
    assert.deepEqual(await pick("gpt-6-luna"),["gpt-6-luna","codex","gpt-6-luna"])
    await run(async () => { daemon.refuse.route = fault("invalid","That model is not in the catalog."); await frame() })
    assert.deepEqual(await pick("claude-sonnet-5-6"),["gpt-6-luna","codex","gpt-6-luna"])
    assert.equal(await text("#chat-error"),"That model is not in the catalog.")
    await run(async () => { daemon.refuse = {}; await send("Hello") })
    assert.ok(await run(() => $("model").disabled && $("folder").disabled))
    await run(async () => { chat("done",{status:"completed"}); await frame() })
    // The client is fixed now, so only its models are offered.
    assert.deepEqual(await run(() => [$("model").disabled,$("folder").disabled,Array.from($("model").options).every(({value}) => value.startsWith("gpt"))]),[false,true,true])
  })

  test("The viewer reads its file again once after each lost connection",options,async t => {
    const {run,clean} = await open(t,"finished")
    const reads = await run(async () => {
      const reads = [], count = () => calls.filter(({name}) => name === "view_load").length
      const live = status => events["live-connection"]({payload:{run:daemon.run,status}})
      document.dispatchEvent(new CustomEvent("fern-view",{detail:{agent:"lead",path:"src/region.ts"}}))
      await until(() => document.querySelector("#viewer .viewer-document").innerText.includes("One line"))
      reads.push(count())
      for (const wanted of [2,3]) {
        for (const status of ["disconnected","connecting"]) live(status)
        daemon.row("file",{agent_id:"lead",path:"src/region.ts",seq:wanted})
        live("live")
        await until(() => count() >= wanted)
        reads.push(count())
      }
      return reads
    })
    assert.deepEqual(reads,[1,2,3])
    await clean()
  })

  test("The last model chosen wins however late the answers come, and a message waits for it",options,async t => {
    const {run,clean} = await open(t,"first")
    const seen = await run(async () => {
      const {invoke} = daemon, held = [], seen = []
      daemon.invoke = async (name,args) => {
        if (args?.body?.op === "route") await new Promise(resolve => held.push(resolve))
        return invoke.call(daemon,name,args)
      }
      for (const model of ["gpt-6-luna","claude-sonnet-5-6","gpt-6.3-astra"]) { $("model").value = model; $("model").onchange() }
      $("message").value = "Hello"
      $("composer").requestSubmit()
      await frame()
      // The newest one gets through first.
      while (held.length) { held.pop()(); await frame(); seen.push($("model").value) }
      return seen
    })
    assert.deepEqual([...new Set(seen)],["gpt-6.3-astra"])
    await run(() => until(() => sent("send").length))
    assert.deepEqual(await run(() => [daemon.model,daemon.rows.find(row => row.text === "Hello").model]),["gpt-6.3-astra","gpt-6.3-astra"])
    await clean()
  })

  test("A turn that agents started counts them, without the notes of Fern",options,async t => {
    const {run,clean} = await open(t,"finished")
    const from = (...ids) => ids.map(from => ({from,kind:from === "fern" ? "note" : "done",status:from === "fern" ? null : "idle"}))
    for (const [cause,shown,tag] of [
      [from("w1","w2","fern","w3"),"3 agent messages","BUTTON"],
      [from("fern","w2"),/ finished$/,"BUTTON"],
      [from("fern","fern"),"Fern’s note","SPAN"]
    ]) {
      const chip = await run(async cause => {
        daemon.begin({id:"c"+Math.random(),from:"agents",text:"",cause})
        chat("done",{status:"completed"})
        await frame()
        const node = Array.from(document.querySelectorAll(".crew-cause")).at(-1)
        return {text:node.textContent,tag:node.tagName}
      },cause)
      assert.equal(chip.tag,tag)
      if (typeof shown === "string") assert.equal(chip.text,shown)
      else assert.match(chip.text,shown)
    }
    await clean()
  })

  test("Launching Fern again in another folder moves only an empty session",options,async t => {
    for (const [scene,moved] of [["first",true],["working",false]]) {
      const {run,clean} = await open(t,scene)
      const home = await run(() => daemon.workspace)
      const launch = folder => run(async folder => {
        events["launched-again"]({payload:folder})
        await frame()
        return {folder:daemon.workspace,receipt:$("receipt").hidden ? "" : $("receipt").textContent}
      },folder)
      for (const same of [null,home]) assert.deepEqual(await launch(same),{folder:home,receipt:""})
      const receipt = moved ? "" : "This session runs in "+home+". Run /restart to change the folder."
      assert.deepEqual(await launch("/orchid"),{folder:moved ? "/orchid" : home,receipt})
      await clean()
    }
  })

  test("A first message asks for a folder, and none means nothing is sent",options,async t => {
    const {run,text} = await open(t,"first",{before:daemon => {
      daemon.workspace = null
      const invoke = daemon.invoke
      window.folder = null
      daemon.invoke = (name,args) => name === "choose_workspace" ? window.folder : invoke.call(daemon,name,args)
    }})
    await run(() => send("Hello"))
    assert.match(await text("#chat-error"),/^Choose a folder to start\./)
    assert.deepEqual(await run(() => [$("message").value,sent("send").length]),["Hello",0])
    await run(async () => { window.folder = "/project"; $("composer").requestSubmit(); await until(() => said().length === 1) })
    assert.deepEqual(await run(() => [daemon.workspace,$("subject").textContent]),["/project","project"])
  })

  test("Saved notes and images leave with the message they were added to",options,async t => {
    const {run} = await open(t,"finished",{before:daemon => {
      const invoke = daemon.invoke
      daemon.invoke = async (name,args) => name !== "local_data" ? invoke.call(daemon,name,args) : args.area === "memory" && args.body.op === "recall" ?
        {recall:true,tokens:20,heading:"My notes:",items:[{id:"1",text:"Use pnpm.",tokens:12,why:["pnpm"]}]} : {}
    }})
    await run(async () => {
      const canvas = document.createElement("canvas")
      canvas.width = canvas.height = 20
      const file = new File([await new Promise(done => canvas.toBlob(done))],"map.png",{type:"image/png"}), data = new DataTransfer()
      data.items.add(file)
      $("chat").dispatchEvent(new DragEvent("drop",{dataTransfer:data,bubbles:true,cancelable:true}))
      await until(() => document.querySelector(".image-list img"))
      type("Install the package")
      await until(() => !$("recall").hidden)
      $("recall").querySelector("input").click()
      $("composer").requestSubmit()
      await until(() => document.querySelector(".note-receipt"))
    })
    const [body] = await run(() => sent("send"))
    assert.equal(body.text,"Install the package")
    assert.equal(body.wire,"Install the package\n\nMy notes:\n- Use pnpm.")
    assert.match(body.images[0],/^data:image\/png;base64,/)
    assert.deepEqual(await run(() => [said().at(-1),document.querySelectorAll(".image-list img").length,$("recall").hidden]),["Install the package",0,true])
    // A picture alone is a message as well.
    await run(async () => { chat("done",{status:"completed"}); chat("turn",{id:"pic",text:"",images:2}); await frame() })
    assert.equal(await run(() => said().at(-1)),"2 images")
  })

  // The daemon's test takes the same messages.
  test("A message says that its notes were on offer, checked or not",options,async t => {
    const sends = JSON.parse(readFileSync(new URL("../../cli/src/session/offered.json",import.meta.url),"utf8"))
    for (const how of ["checked","unchecked"]) {
      const {run} = await open(t,"finished",{before:`daemon => {
        const invoke = daemon.invoke
        daemon.invoke = async (name,args) => name !== "local_data" ? invoke.call(daemon,name,args) : args.area === "memory" && args.body.op === "recall" ?
          {recall:true,tokens:20,heading:"My saved notes:",items:[{id:"1",text:${JSON.stringify(sends.note)},tokens:12,why:["parser"]}]} : {}
      }`})
      await run(`async () => {
        type(${JSON.stringify(sends[how].text)})
        await until(() => !$("recall").hidden)
        if (${how === "checked"}) $("recall").querySelector("input").click()
        $("composer").requestSubmit()
        await until(() => sent("send").length)
      }`)
      const [{id,...body}] = await run(() => sent("send"))
      assert.deepEqual(body,sends[how])
    }
  })

  test("A screen reader hears what arrives, not the conversation that was already there",options,async t => {
    const {run} = await open(t,"finished")
    const live = () => run(() => Array.from(document.querySelectorAll("#messages .assistant"),node => node.closest("[aria-live]").getAttribute("aria-live")))
    const before = await live()
    assert.ok(before.length > 1 && before.every(value => value === "off"))
    await run(async () => { await send("Next"); chat("item",{item:{id:"new",role:"assistant",text:"Done."}}); await frame() })
    assert.equal((await live()).at(-1),"polite")
  })

  test("A ! makes the field say that Enter runs a command, and only at the start of what the user typed",options,async t => {
    const {run,text,clean} = await open(t,"finished")
    const field = value => run(async value => {
      type(value); await frame()
      return [$("composer").dataset.mode,$("shell-hint").innerText,getComputedStyle($("message")).fontFamily.includes("Mono"),
        $("message").getAttribute("aria-description").split(".")[0]]
    },value)
    const plain = ["plain","",false,"Enter to send or steer"], runs = "Enter to run this command"
    assert.deepEqual(await field("Hello !ls"),plain)
    assert.deepEqual(await field(" !ls"),plain)
    assert.deepEqual(await field("!ls"),["command","Enter runs this on your computer, in orchid. The Orchestrator gets the output.",true,runs])
    assert.equal(await run(() => $("shell-hint").getAttribute("role")),"status")
    for (const nothing of ["!","!  "]) {
      assert.deepEqual(await field(nothing),["command","Type a shell command after the !",true,runs])
      assert.deepEqual(await run(async () => { keypress($("message"),"Enter"); await frame(); return daemon.calls.filter(({op}) => ["send","command"].includes(op)) }),[])
    }
    assert.deepEqual(await field(""),plain)

    // Enter alone runs it, and the field is free again.
    const [body] = await run(async () => { type("! ls -a"); keypress($("message"),"Enter"); await until(() => sent("command").length && !$("message").value); return sent("command") })
    assert.equal(body.text,"! ls -a")
    assert.match(await text("#messages .command"),/^ls -a Running esc stop$/)
    assert.equal(await run(() => sent("send").length+said().filter(text => text.includes("ls -a")).length),0)
    assert.deepEqual([await run(() => $("composer").dataset.mode),await text("#shell-hint")],["plain",""])
    // The arrow keys bring it back.
    assert.equal(await run(() => { keypress($("message"),"ArrowUp"); return $("message").value }),"!ls -a")
    await clean()
  })

  test("An answer to an agent and an edited follow-up stay messages, also with a ! at the start",options,async t => {
    const {run,text} = await open(t,"queued")
    await run(() => until(() => shown("#question .ask").length))
    const [mode,quoted] = await run(async () => {
      type("!yes"); document.querySelector("#question .ask").click(); await frame()
      const {mode} = $("composer").dataset
      keypress($("message"),"Enter")
      await until(() => sent("send").length)
      return [mode,sent("send")[0].text]
    })
    assert.equal(mode,"plain")
    assert.match(quoted,/^> .*\n\n!yes$/s)
    await run(async () => {
      named("Edit",$("outbox")).click()
      await until(() => $("outbox").querySelector("textarea:not([hidden])"))
      const field = $("outbox").querySelector("textarea:not([hidden])")
      field.value = "!rm notes.md"; field.oninput(); keypress(field,"Enter"); await frame()
    })
    assert.match(await text("#chat-error"),/A follow-up is a message/)
    assert.deepEqual(await run(() => [sent("command").length,sent("edit").filter(({text}) => text).length]),[0,0])
  })

  test("A command shows its output while it runs, a link opens, and Escape stops it before the reply",options,async t => {
    const {run,text,clean} = await open(t,"working")
    await run(async () => {
      await send("!login")
      const {id} = sent("command")[0]
      window.id = id
      // A link can arrive in two parts, and a script tag is only text.
      daemon.print(id,"Open https://example.org/dev")
      daemon.print(id,"ice?code=8f3a.\n<b>waiting</b>")
      await frame()
    })
    assert.match(await text("#messages .command"),/^login Running Open https:\/\/example\.org\/device\?code=8f3a\. <b>waiting<\/b> esc stop$/)
    assert.equal(await run(() => { shown("#reference"); document.querySelector(".command .fern-link").click(); return $("reference").querySelector("p").textContent }),"https://example.org/device?code=8f3a")
    await run(() => $("reference").close())
    // The turn goes on, so only the row says what Escape stops.
    assert.deepEqual(await run(() => shown("kbd")),["esc"])
    const escape = () => run(async () => { keypress($("message"),"Escape"); await frame(); return [sent("stop_command").length,sent("stop").length] })
    assert.deepEqual(await escape(),[1,0])
    await run(() => until(() => shown(".command .result").join() === "Stopped"))
    assert.deepEqual(await escape(),[1,1])
    await clean()
  })

  test("A window that opens later shows every command as it ended, and the running one goes on",options,async t => {
    const {run,text,clean} = await open(t,"commanded")
    const results = () => run(() => shown(".command > summary"))
    const ended = ["git status --short Succeeded","npm test -- region Exit code 1","npm run dev Stopped","seq 100000 Succeeded",
      "docker compose logs -f Interrupted"]
    await run(() => until(() => shown(".command").length === 6))
    assert.deepEqual(await results(),[...ended,"npm login Running"])
    assert.match(await text(".printed p"),/^The first 564,894 characters are not shown\. All of it is in .*18\.log \| The daemon stopped while it ran\. Fern does not run it again\.$/)
    // The end of a long output is what counts.
    assert.ok(await run(() => { const output = document.querySelectorAll(".printed pre")[3]; return output.scrollHeight-output.clientHeight-output.scrollTop < 2 }))
    await run(async () => { daemon.drop(); daemon.back(); await frame(); daemon.print("k6","\nLogged in as you.\n"); daemon.over("k6",{code:0}); await frame() })
    assert.deepEqual(await results(),[...ended,"npm login Succeeded"])
    assert.match(await text(".command:last-child pre"),/browser\.\.\. Logged in as you\.$/)
    // The Orchestrator answers. Nothing looks like a message that the user wrote.
    await run(async () => {
      daemon.items = [{id:"r1",at_ms:0,text:"!npm login",images:0,status:"queued",command:true}]
      daemon.waiting("busy"); await frame()
    })
    assert.match(await text("#outbox"),/Result of npm login Remove$/)
    const before = await run(() => said().length)
    await run(async () => { daemon.items = []; daemon.waiting(null); chat("turn",{id:"r1",from:"command",text:"!npm login"}); await frame() })
    assert.equal(await run(() => said().length),before)
    assert.match(await text(".identity-line:last-child"),/after your command$/)
    await clean()
  })

  test("The conversation shows a command once, however the daemon answers",options,async t => {
    const {run,text} = await open(t,"finished")
    const ids = await run(async () => {
      daemon.down = true
      await send("!make")
      daemon.emit("session-event",{type:"offline"})
      daemon.down = false
      daemon.back()
      await until(() => shown(".command").length)
      return sent("command").map(({id}) => id)
    })
    assert.ok(ids.length > 1 && new Set(ids).size === 1,ids.join())
    assert.deepEqual(await run(() => [shown(".command").length,$("message").value]),[1,""])
    // A refusal keeps what the user typed.
    await run(async () => { daemon.refuse.command = fault("window","Only the window of Fern Desktop can run a command."); await send("!ls"); await frame() })
    assert.equal(await run(() => $("message").value),"!ls")
    assert.match(await text("#chat-error"),/Only the window/)
  })
})
