import assert from "node:assert/strict"
import {describe,test} from "node:test"
import {chrome,desktop} from "./sidebar-page.mjs"

const options = {skip:chrome ? false : "Set CHROME_BIN to run Chromium",timeout:30000}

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
  // What the person sees after opening the window, by situation. `not` must be absent.
  const situations = {
    first:{"#welcome":/What are we working on/,"nav":/^orchid$/,not:["#thinking","#blocked","#receipt","#messages *"]},
    working:{"#messages":/Take issue #2318.*Coder’s question.*own worktree/,"#operation":/Writing/,"#elapsed":/41s/,"#question":/up to 1 s/,"#tree":/Live tenant migration.*Waiting/,not:["#welcome","#blocked"]},
    rebooted:{"#messages":/Stopped after 1m 8s.*The daemon stopped during this turn\. The daemon restarted\. It interrupted 3 agents: w4, w5, w6\.$/,"#paused":/Waiting for your next message/,not:["#thinking","#blocked","#chat-error"]},
    foreign:{"#welcome":/What are/,"#blocked":/could not read the session.*30 more days\. Run \/restart$/,not:["#receipt","#chat-error"]},
    unreadable:{"#welcome":/What are/,"#receipt":/fern\.db was damaged.*fern\.db\.broken-1/,not:["#blocked","#chat-error"]},
    finished:{"#messages":/Everything is merged/,not:["#thinking","#blocked","#receipt","#question"]},
    stuck:{"#metrics":/No update from Claude Code for 1m 4s/,"#replace":/^Restart Claude Code$/,"#escape":/stop/},
    stopped:{"#messages":/Exit code 137\. The next message starts a new process/,not:["#thinking","#blocked","#replace"]},
    lost:{"#blocked":/exits right after it starts.*Restart Claude Code Run \/restart$/,"#messages":/Take issue/},
    compacting:{"#messages":/Now write the runbook/,"#operation":/Compacting context/,"#metrics":/minute or two/},
    tidying:{"#receipt":/Compacting the context between turns/,not:["#thinking"]},
    queued:{"#outbox":/2 follow-ups Queued for the next reply.*changelog.*settings page/}
  }
  for (const [scene,{not = [],...seen}] of Object.entries(situations)) test("The window opens on: "+scene,options,async t => {
    const {run,text,clean} = await open(t,scene)
    await run(() => until(() => shown("#tree .node").length > 0))
    for (const [selector,wanted] of Object.entries(seen)) assert.match(await text(selector),wanted,selector)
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

  test("Older rows arrive above without moving what the person reads, each once and in order",options,async t => {
    const {run,clean} = await open(t,"long")
    assert.ok(await run(() => until(() => document.querySelectorAll("#messages .user").length > 20)))
    assert.equal(await run(() => $("transcript").scrollTop+$("transcript").clientHeight >= $("transcript").scrollHeight-1),true)
    assert.equal(await run(() => sent("page").length),0)
    const moved = await run(async () => {
      const log = $("transcript"), jumps = []
      while (document.querySelectorAll("#messages .user").length < daemon.rows.filter(row => row.type === "turn").length) {
        const count = document.querySelectorAll("#messages .user").length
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
      // The daemon takes the message and dies before it answers.
      const invoke = daemon.invoke
      daemon.invoke = async function(name,args) {
        await invoke.call(this,name,args)
        if (args?.body?.op !== "send") return {}
        daemon.invoke = invoke
        daemon.drop()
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

  // The first start after the update. Storage goes only once the daemon has the chat.
  const thread = "00000000-0000-4000-a000-000000000001", run = "r"+"b".repeat(32)
  const stored = {"fern.threads.v1":[{thread,run,workspace:"/old",driver:"claude",model:"claude-opus-5-6",effort:"high"},{thread:"older",run,workspace:"/older"}],
    "fern.lead.v1":[{run:"other",seq:1},{run,seq:40,gaps:[38],answered:[12]}],"fern.followups.v1":[],"fern.defaultRoute.v1":{model:"claude-sonnet-5-6",effort:"high",revised:true}}
  for (const [name,scene,refusal,kept,opened] of [
    ["taken over","first",null,false,true],
    ["not needed, the session has messages","finished",null,false,true],
    ["refused, so the next start tries again","first",["store","The session store is read only."],true,true],
    ["unanswered","first",["offline","The Fern daemon did not start."],true,false]
  ]) test("The newest saved chat is "+name,options,async t => {
    const page = await open(t,scene,{stored,before:"(daemon,fault) => { const refusal = "+JSON.stringify(refusal)+"; if (refusal) daemon.refuse.adopt = fault(...refusal);"+
      "const handle = daemon.handle; daemon.handle = body => { if (body.op === 'adopt') window.there = Object.keys(localStorage).filter(key => key.includes('threads')).length; return handle.call(daemon,body) } }"})
    const state = await page.run(() => ({adopt:sent("adopt"),opened:calls.some(({name}) => name === "session_open"),
      kept:Object.keys(localStorage).filter(key => /threads|lead|followups/.test(key)).length,there:window.there}))
    assert.deepEqual(state.adopt,[{op:"adopt",run,thread,workspace:"/old",driver:"claude",model:"claude-opus-5-6",effort:"high",read:{seq:40,gaps:[38],answered:[12]}}])
    assert.equal(state.kept,kept ? 3 : 0)
    assert.equal(state.opened,opened)
    if (!refusal) assert.equal(state.there,1)
    // The old chat keeps its own model, client and folder.
    if (name === "taken over") {
      assert.match(await page.text("#messages"),/^This session continues your last chat/)
      assert.equal(await page.text("#welcome"),"")
      assert.deepEqual(await page.run(() => [$("model").value,$("folder").disabled,sent("route").length]),["claude-opus-5-6",true,0])
    }
    await page.clean()
  })

  test("An empty session starts with the model the person chose before, a running one keeps its own",options,async t => {
    for (const [scene,model,revised,wanted] of [["first","claude-sonnet-5-6",true,"claude-sonnet-5-6"],["first","claude-sonnet-5-6",false,"claude-opus-5-6"],["finished","claude-sonnet-5-6",true,"claude-opus-5-6"]]) {
      const {run,clean} = await open(t,scene,{stored:{"fern.defaultRoute.v1":{model,effort:"high",revised}}})
      assert.deepEqual(await run(async () => { await frame(); return [$("model").value,daemon.model,localStorage.getItem("fern.defaultRoute.v1")] }),[wanted,wanted,null],scene)
      await clean()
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

  test("A screen reader hears what arrives, not the conversation that was already there",options,async t => {
    const {run} = await open(t,"finished")
    const live = () => run(() => Array.from(document.querySelectorAll("#messages .assistant"),node => node.closest("[aria-live]").getAttribute("aria-live")))
    const before = await live()
    assert.ok(before.length > 1 && before.every(value => value === "off"))
    await run(async () => { await send("Next"); chat("item",{item:{id:"new",role:"assistant",text:"Done."}}); await frame() })
    assert.equal((await live()).at(-1),"polite")
  })
})
