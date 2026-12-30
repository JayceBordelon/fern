// Every screen of the window, in one order that a single page can walk through. Each function
// runs in the page of sidebar-page.mjs and drives the real modules through the scripted daemon.
export const scenes = {
  // Install the replies the panels ask Rust for. Later scenes change `replies`.
  async empty() {
    const png = () => {
      const canvas = document.createElement("canvas")
      canvas.width = canvas.height = 60
      canvas.getContext("2d").fillRect(0,0,30,60)
      return canvas.toDataURL()
    }
    const day = 1797886900000
    const learned = {kind:"learned",at:day,edited:day}, own = {kind:"user",at:day}
    const note = {scope:"workspace",stage:"any",enabled:true,helpful:null,source:own,for:[],against:[]}
    window.replies = {
      recent_failures:() => [{harness:"codex",stage:"turn",code:"timed_out",at:day,count:2}],
      code_files:() => [
        {author:"w1",files:{"src/trail.rs":"M","src/profile.rs":"?","src/old.rs":"D"}},
        {author:"w2",files:{"docs/map.md":"M"},notice:"One file is too large to list."}],
      code_preview:() => "@@ -1,3 +1,3 @@\n fn main() {\n-  old(1);\n+  new(2);\n }\n",
      view_load:({request:{path,view}}) => ({path,agent:"w1",title:path.split("/").at(-1),reveal:true,...window.documents(path,view)}),
      discover_connections:({harness}) => harness === "agy" ? new Promise(() => {}) : harness === "codex" ? {harness,state:"timeout",servers:[]} :
        {harness,state:"ok",servers:Object.entries({files:"connected",linear:"auth",maps:"approval",mail:"denied",old:"failed",off:"disabled"})
          .map(([name,status]) => ({name,status,tools:["read"]}))},
      local_data:({area,body}) => area === "ledger" ?
        {items:Array.from({length:40},(_,seq) => ({kind:"tool",tool:"read",status:"ok",ts_ms:day,harness:"claude",seq:seq+1}))} :
        body.op === "recall" ? {recall:true,tokens:20,heading:"My notes:",items:/trail/.test(body.query) ? [
          {id:"n1",text:"Use kilometers.",tokens:6,why:["distance"],source:own,scope:"workspace"},
          {id:"n2",text:"Draw axes in gray.",tokens:6,why:["chart"],source:learned,scope:"everywhere",overrides:["Draw axes in red."]}] : []} :
        body.op === "impact" ? {learning:true,weeks:[{offered:4,included:3,skipped:1,helpful:2,unhelpful:1,estimated_added_tokens:40}]} :
        body.op === "list" ? {recall:true,learning:true,saves:true,
          unreadable:[{file:"global/deploy.md",reason:"This looks like a password or a key. Keep those out of notes."}],items:[
          {...note,id:"a",text:"Use pnpm instead of npm.",always:true,helpful:true,for:[{quote:"No, use pnpm.",at:day}]},
          {...note,id:"b",text:"Write short commits.",enabled:false,source:learned,conflicts:[{text:"Write long commits."}]}],
          suggestions:[{...note,id:"c",text:"Prefer tables.",ready:true,days:2,for:[{quote:"A table please.",at:day}]},
            {...note,id:"d",text:"Skip emoji.",ready:false,days:1}]} : {}
    }
    window.documents = (path,view) => view === "diff" ? {kind:"diff",text:window.replies.code_preview()} :
      /png$/.test(path) ? {kind:"image",data:png()} : /html$/.test(path) ? {kind:"html",text:"<h1>Report</h1>"} :
      /md$/.test(path) ? {kind:"markdown",text:"# Map\n\nRead [the source](src/trail.rs#L2) or `code`.\n\n| Name | Value |\n|---|---|\n| km | [link](a.md) |\n\n```js\nconst n = 1 // note\n```"} :
      /csv$/.test(path) ? {kind:"table",text:"place,km\nHut,12\nPeak,20"} :
      /ipynb$/.test(path) ? {kind:"notebook",text:JSON.stringify({cells:[{cell_type:"markdown",source:"Read [the map](a.md)."},
        {cell_type:"code",execution_count:1,source:"km = 12 # note",outputs:[{output_type:"stream",text:"12"},{output_type:"error",ename:"Lost",evalue:"No path"}]}]})} :
      /zip$/.test(path) ? {kind:"archive",entries:[["maps/a.png",900],["maps/",0]],total:2,size:900} :
      /docx$/.test(path) ? {kind:"document",text:"Trail plan\nStart early."} :
      /bin$/.test(path) ? {kind:"binary",type:"Data file",size:9,hex:btoa("trail map"),notice:"This file has no preview."} :
      {kind:"source",text:Array.from({length:90},(_,i) => 'const line'+i+' = call("text", '+i+') // note').join("\n")}
    const {core} = window.__TAURI__, invoke = core.invoke
    core.invoke = async (name,args) => {
      const known = await invoke(name,args)
      return Object.hasOwn(window.replies,name) ? window.replies[name](args) : known
    }
    window.named = (label,root = document) => Array.from(root.querySelectorAll("button"))
      .find(node => node.checkVisibility() && node.textContent.trim().startsWith(label))
    window.picture = png
    window.item = (id,role,text,more) => chat("item",{item:{id,role,text,...more}})
    window.dismiss = () => { for (const node of document.querySelectorAll("dialog[open]")) node.close() }
    $("message").placeholder ||= "How can I help?"
  },
  commands() { return (type("/"),until(() => !$("commands").hidden)) },
  shell() { return (type("!npm login"),until(() => $("shell-hint").innerText)) },
  async images() {
    type("")
    const bytes = await (await fetch(picture())).blob()
    const data = new DataTransfer()
    for (const name of ["map.png","profile.png"]) data.items.add(new File([bytes],name,{type:"image/png"}))
    data.items.add(new File(["x"],"notes.txt",{type:"text/plain"}))
    $("chat").dispatchEvent(new DragEvent("drop",{dataTransfer:data,bubbles:true,cancelable:true}))
    await until(() => document.querySelectorAll(".image-list img").length === 2)
  },
  async dropping() {
    const data = new DataTransfer()
    data.items.add(new File(["x"],"map.png",{type:"image/png"}))
    $("composer").dispatchEvent(new DragEvent("dragover",{dataTransfer:data,bubbles:true,cancelable:true}))
  },
  async settings() {
    document.querySelector(".image-veil").hidden = true
    document.querySelectorAll(".image-list button").forEach(node => node.click())
    $("settings").click()
    for (const node of $("preferences").querySelectorAll("details")) node.open = true
    for (const name of ["Codex","Claude Code","Antigravity"]) named("Check "+name).click()
    await until(() => $("history-more").checkVisibility() && document.querySelector(".memory li"))
    // Only the Mac app has a Dock.
    $("dock-icon").hidden = false
    $("dock-icon").querySelector("[value=light]").checked = true
    for (const node of $("learning").querySelectorAll("details")) node.open = true
    $("mode").value = "stop"
    $("mode").dispatchEvent(new Event("change",{bubbles:true}))
    named("Delete",$("learning")).click()
    $("agy-hint").hidden = false
    $("icon-error").textContent = "Could not change the icon."
    $("page-error").textContent = "Your browser did not open."
  },
  async editing() {
    named("Cancel",document.querySelector(".memory-question")).click()
    named("Edit",$("learning")).click()
    $("mode").value = "logout"
    $("mode").dispatchEvent(new Event("change",{bubbles:true}))
    $("dock-icon").disabled = true
    // The state a required choice leaves behind.
    document.querySelector("#effort + .picker").setAttribute("aria-invalid","true")
  },
  picker() {
    $("dock-icon").disabled = false
    document.querySelector("#effort + .picker").removeAttribute("aria-invalid")
    $("model").options[2].disabled = true
    const button = document.querySelector("#model + .picker")
    // The list closes when its button is out of sight.
    button.scrollIntoView({block:"center"})
    button.click()
    return until(() => document.querySelector(".picker-option")?.checkVisibility())
  },
  erase() {
    if (document.querySelector(".picker-list")) document.querySelector("#model + .picker").click()
    $("model").options[2].disabled = false
    $("history-delete").click()
  },
  async failures() {
    $("erase-history").close()
    $("diagnostics").click()
    await until(() => $("error-list").children.length)
  },
  ending() { dismiss(); $("confirm-close").showModal() },
  reference() {
    dismiss()
    document.dispatchEvent(new CustomEvent("fern-link",{detail:{href:"https://example.com/trail?page=1"}}))
  },
  recall: async () => {
    dismiss()
    type("Draw the trail profile")
    await until(() => !$("recall").hidden)
    $("recall").querySelector("details").open = true
    $("recall").querySelector("input").click()
  },
  async streaming() {
    $("composer").requestSubmit()
    await until(() => document.querySelector(".note-receipt"))
    document.querySelector(".note-receipt").open = true
    chat("plan",{steps:[{step:"Read",status:"completed"},{step:"Draw",status:"inProgress"},{step:"Check",status:"pending"}]})
    for (const [id,status] of ["completed","failed","declined","interrupted","inProgress"].entries())
      item("run"+id,"activity","cargo test --all",{kind:"commandExecution",status,exitCode:id,args:[["Folder","/project"]]})
    item("web","activity","",{kind:"webSearch",status:"completed",target:"trail",sources:[{title:"Trail guide",url:"https://example.com/guide"}]})
    item("edit","activity","Edited src/trail.rs",{kind:"fileChange",status:"completed",target:"src/trail.rs"})
    for (const node of document.querySelectorAll("#messages details")) node.open = true
    document.querySelector("#messages .edit-diffs")?.scrollIntoView()
    await until(() => document.querySelector(".source-open"))
    item("answer","assistant","## Profile\n\nSee [the map](https://example.com/map) or [trail.rs](src/trail.rs#L2) and `code`.\n\n- [x] Read\n- [ ] Draw\n\n> Quote\n\n| Name | Link |\n|---|---|\n| km | [guide](https://example.com/a) |\n\n```js\nconst n = 1 // note\n```")
    await until(() => document.querySelector(".codebar"))
    const lines = document.querySelectorAll("#messages .identity-line"), cause = document.createElement("button")
    // What app.js adds to a turn that a worker started.
    Object.assign(cause,{type:"button",className:"crew-cause",textContent:"Coder finished",title:"Open Coder"})
    cause.dataset.family = "gpt"
    lines[lines.length-1].append(cause)
  },
  original() {
    document.querySelector("#messages [data-side=base]").click()
    return until(() => document.querySelector(".source-back:not([hidden])"))
  },
  command() {
    chat("approval",{request:1,kind:"command",command:"cargo build\ncargo test",path:"/project",reason:"Build the trail page",session:"cargo",note:"Runs outside the sandbox."})
    chat("approval",{request:2,kind:"edit",path:"/project/src",reason:"Write a file"})
  },
  batch() {
    chat("resolved",{request:1}); chat("resolved",{request:2})
    for (const request of [3,4]) chat("approval",{request,batch:"b",kind:"mcp",command:"computer",reason:"Click Save?",stops:true,
      fields:[{id:"app",label:"Application",options:["Maps","Notes"]},{id:"n",label:"Times",type:"integer"},{id:"why",label:"Reason"}]})
    $("prompt-box").querySelector("form").requestSubmit()
  },
  question() {
    chat("resolved",{request:3}); chat("resolved",{request:4})
    chat("questions",{request:5,questions:[{id:"unit",question:"Which unit?",options:[{label:"Kilometers",description:"Metric"},{label:"Miles"}]}]})
  },
  questions() {
    chat("resolved",{request:5})
    const options = [{label:"Kilometers",description:"Metric",preview:"12 km"},{label:"Miles",description:"Imperial"}]
    chat("questions",{request:6,claude:true,questions:[{id:"unit",header:"Units",question:"Which unit?",options},
      {id:"axes",question:"Which axes?",multiSelect:true,options}]})
    document.querySelectorAll(".claude-questions label input")[0].checked = true
    document.querySelectorAll(".claude-questions label input")[4].checked = true
    named("Reply",$("messages")).click()
  },
  handoff() {
    chat("resolved",{request:6})
    chat("handoff",{request:7,state:"ask",driver:"claude",clients:["codex","agy"],server:"linear",operation:"create_issue",
      resource:"Trail",arguments:'{"title":"Profile"}',routes:{codex:"Codex asks first",agy:"Antigravity asks first"},repeat:true})
    chat("handoff",{request:8,state:"ask",driver:"claude",clients:["codex"],server:"mail",operation:"send",resource:"A",arguments:"{}",routes:{codex:"Codex asks first"}})
  },
  // Closed groups have their own icon.
  making() {
    chat("handoff",{request:7,state:"running",client:"codex"})
    for (const node of document.querySelectorAll("#messages details")) node.open = false
  },
  async followups() {
    for (const node of document.querySelectorAll("#messages details")) node.open = true
    chat("handoff",{request:7,state:"done",client:"codex",server:"linear",operation:"create_issue",status:"done"})
    chat("handoff",{request:8,state:"done",client:"codex",server:"mail",operation:"send",status:"failed"})
    chat("notice",{message:"Could not stop the reply.",stopping:false})
    for (const text of ["Use kilometers","Label the axes","Check both themes"]) await window.send(text)
    await until(() => document.querySelectorAll(".followups li").length === 3)
  },
  async waiting() {
    chat("notice",{message:"The client needs a decision.",approval:true})
    chat("done",{status:"failed",message:"The client disconnected."})
    daemon.items[0].status = "unconfirmed"
    daemon.waiting("unconfirmed")
    named("Edit",$("outbox").querySelectorAll("li")[1]).click()
    await until(() => $("outbox").querySelector("textarea:not([hidden])"))
    const field = $("outbox").querySelector("textarea:not([hidden])")
    field.value = ""
    field.oninput()
  },
  async ended() {
    for (let node; node = named("Cancel",$("outbox")) || named("Remove",$("outbox"));) {
      node.click()
      await frame()
    }
    chat("notice",{message:"The client needs a decision.",approval:true})
    await until(() => {
      $("transcript").dispatchEvent(new WheelEvent("wheel",{deltaY:-300}))
      $("transcript").scrollTop = 0
      return !$("latest").hidden
    })
  },
  // The client is silent during a turn, and then the session cannot go on.
  async silent() {
    chat("turn",{id:"silent",text:"How far is it?"})
    chat("quiet",{seconds:64})
    await until(() => !$("replace").hidden)
  },
  async commanded() {
    for (const [id,end] of [["k1",{code:0}],["k2",{code:1,cut:2001,file:"/project/8.log"}],["k3",{status:"stopped"}],["k4",null]]) {
      daemon.command({id,text:"!npm login"})
      daemon.print(id,"Open https://example.org/device\nWaiting…")
      if (end) daemon.over(id,end)
    }
    await until(() => document.querySelectorAll(".command").length === 4)
    document.querySelector(".command").open = false
  },
  async trouble() {
    chat("done",{status:"failed",message:"Claude Code exited."})
    chat("trouble",{message:"Claude Code exits right after it starts.",offer:["replace","restart"]})
    await frame()
  },
  async refused() {
    chat("trouble",{message:null})
    daemon.refuse.restart = {code:"agents",message:"Finish or cancel these first.",agents:[{id:"w1",title:"Draw the profile",state:"working"},{id:"t4",title:"Check it",state:"queued"}]}
    await window.send("/restart")
  },
  async offline() {
    daemon.refuse = {}
    type("")
    daemon.drop()
    await frame()
  },
  async crew() {
    daemon.rows = []
    daemon.back()
    connection("connecting")
    const states = [["claude-sonnet-5-6","in_progress"],["gpt-6.3-astra","in_progress"],["agy:claude-opus-5-5","failed"],
      ["gemini-4-neon","done"],["claude-haiku-5-5","in_progress"],["claude-fable-5-2","stopped"],["other","in_progress"]]
    const follow_up = "Keep axis labels separate at 320px. Check the narrow layout."
    const rubric = {state:"open",passed:0,total:1,changes:[],
      returns:[{agent:"w1",failed:[{id:"C1",evidence:"Overlap at 320px.",follow_up}]}],
      criteria:[{id:"C1",area:"interface",pass:"Axis labels fit.",basis:{kind:"project",text:"DESIGN.md"},
        check:"Measure at 320px.",result:"fail",confirmed:{by:"w3",evidence:"The labels touch at 320px."},follow_up,
        evidence:"Labels overlap by 8px.",by:"lead",stale:true}]}
    const recheck = {...rubric,state:"accepted",returns:[],criteria:[{...rubric.criteria[0],stale:false,confirmed:null,follow_up:null}]}
    states.forEach(([model,state],i) => {
      const n = i+1
      agent(n,{model,effort:"high",access:"full",workspace:"own"})
      task(n,{state,model,claimed_by:"w"+n,title:"Draw the profile "+n,brief:"Draw it.",result:state === "done" ? "Drawn." : "",
        rubric:n === 1 ? rubric : n === 4 ? recheck : null,
        parent_task_id:n === 2 || n === 5 ? "t1" : null,created_by:n === 2 || n === 5 ? "w1" : "lead"})
      row("milestone",{agent_id:"w"+n,done:2,total:5,label:"Check spacing"})
    })
    row("worker_state",{agent_id:"w5",state:"waiting",reason:"a build",ts_ms:Date.now()+1000})
    for (let n = 10; n < 18; n++) task(n,{title:"Queued "+n})
    row("agent",{agent_id:"abc",parent_id:"w1",role:"explore",title:"Read heights"})
    row("event",{agent_id:"abc",kind:"agent_start"})
    connection("live")
    row("queue",{running:4,paused:"Plan usage is at 95%"})
    mail({from:"lead",to:"w1",kind:"note",text:"Use the new axes."})
    mail({from:"w1",to:"w2",kind:"note",text:"The axes are ready."})
    mail({from:"w2",to:"lead",kind:"question",text:"Use kilometers?",referred:true})
    await frame()
    if ($("rail").hidden) $("all-done").click()
    await frame()
  },
  rail() { return ($("sidebar-toggle").click(),frame()) },
  async card() {
    if ($("outline").hidden) $("sidebar-toggle").click()
    await frame()
    document.querySelector("[data-key=t1]").click()
    await until(() => !$("changes").hidden)
  },
  folded() {
    document.querySelector("[data-key=t1]").click()
    document.querySelector("[data-key=t1] .toggle").click()
    $("tree-scroll").scrollTop = 0
    return frame()
  },
  reply() { return (document.querySelector("#question .ask").click(),frame()) },
  async diff() {
    named("×",$("question"))?.click()
    $("question").querySelector(".icon")?.click()
    document.dispatchEvent(new CustomEvent("fern-view",{detail:{run,key:1,view:"diff"}}))
    await until(() => document.querySelectorAll(".viewer-counts .plus").length > 1)
  },
  async source() {
    document.dispatchEvent(new CustomEvent("fern-view",{detail:{run,agent:"w1",path:"src/trail.rs",line:3,endLine:5}}))
    await until(() => document.querySelector("#viewer .at-line"))
  },
  async markdown() {
    document.dispatchEvent(new CustomEvent("fern-view",{detail:{run,agent:"w1",path:"docs/map.md"}}))
    await until(() => document.querySelector("#viewer .fern-link"))
    document.querySelector(".viewer-bar [aria-label=Back]").click()
    await until(() => document.querySelector("#viewer .at-line"))
    document.querySelector(".viewer-bar [aria-label=Forward]").click()
    await until(() => document.querySelector("#viewer .fern-link"))
  },
  async page() {
    document.dispatchEvent(new CustomEvent("fern-view",{detail:{run,agent:"w1",path:"docs/report.html"}}))
    await until(() => document.querySelector(".viewer-browser"))
  },
  async image() {
    document.dispatchEvent(new CustomEvent("fern-view",{detail:{run,agent:"w1",path:"docs/map.png"}}))
    await until(() => document.querySelector(".viewer-zoom"))
  },
  ...Object.fromEntries(Object.entries({table:"csv",notebook:"ipynb",archive:"zip",letter:"docx",binary:"bin"}).map(([name,type]) =>
    [name,`async () => {
      document.dispatchEvent(new CustomEvent("fern-view",{detail:{run,agent:"w1",path:"docs/trail.${type}"}}))
      await until(() => document.querySelector(".viewer-name").textContent === "trail.${type}" && !document.querySelector("#viewer [aria-busy]"))
    }`])),
  // The Orchestrator offers a file while a person reads another one.
  async offer() {
    document.dispatchEvent(new CustomEvent("fern-view",{detail:{run,agent:"w1",path:"docs/map.md"}}))
    await until(() => document.querySelector("#viewer .viewer-markdown"))
    document.querySelector(".viewer-document").dispatchEvent(new PointerEvent("pointerdown",{bubbles:true}))
    document.dispatchEvent(new CustomEvent("fern-view",{detail:{run,agent:"w1",path:"docs/map.png",from:"lead"}}))
    await until(() => document.querySelector(".viewer-accept")?.checkVisibility())
  },
  async signedOut() {
    dismiss()
    daemon.signedOut = true
    dispatchEvent(new Event("focus"))
    await until(() => $("sign-in-go").checkVisibility())
  },
  async signingIn() {
    $("sign-in-go").click()
    await until(() => $("sign-in-cancel").checkVisibility())
  },
  async signInFailed() {
    $("sign-in-cancel").click()
    await until(() => named("Try again",$("sign-in")))
  },
  async signedIn() {
    $("sign-in-go").click()
    daemon.arrive()
    await until(() => $("composer").checkVisibility())
  },
  console() {
    document.querySelector(".viewer-bar [aria-label='Close viewer']").click()
    dismiss()
    // xterm.js draws the screen. Everything around it is Fern's.
    $("terminal").hidden = $("end-client").hidden = false
    $("transcript").hidden = $("dock").hidden = true
    $("terminal-note").textContent = "Interactive session · /project"
  }
}
