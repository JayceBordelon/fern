// Loaded only by build-fixture.py --self-test, in an isolated copy of the app.
const visual=false;
async function capture(label){
  if(!visual)return;
  await pause(330);
  await window.__TAURI__.core.invoke("fixture_snapshot",{name:(innerWidth>700?"wide-":"compact-")+label+"-"+checks});
}
const $=id=>document.getElementById(id);
const all=selector=>Array.from(document.querySelectorAll(selector));
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const visible=node=>!!node?.getClientRects().length;
const invoke=(...args)=>window.__TAURI__.core.invoke(...args);
const button=(root,name)=>Array.from(root.querySelectorAll("button")).find(node=>node.textContent===name);
// How often the daemon answered a request of the page. What the page makes of it is then on screen.
const answered={};
document.addEventListener("fixture-answer",({detail})=>{answered[detail]=(answered[detail]||0)+1;});
function writeDraft(value){
  $("message").value=value;
  $("message").dispatchEvent(new Event("input",{bubbles:true}));
}
async function checkComposer(){
  const editor=$("message"), form=$("composer");
  const line=parseFloat(getComputedStyle(editor).lineHeight);
  const resting=form.offsetHeight;
  const aligned=()=>{
    const field=editor.getBoundingClientRect(),box=form.getBoundingClientRect();
    return Math.abs((field.top-box.top)-(box.bottom-field.bottom))<=1 &&
      Math.abs((field.left-box.left)-(box.right-field.right))<=1;
  };
  check(aligned()&&Math.abs(editor.clientHeight-line)<=1,"centered single-line placeholder");
  writeDraft("A");
  check(aligned()&&form.offsetHeight===resting,"first character does not shift the input");
  writeDraft("Can you check the spacing?");
  await capture("typing");
  writeDraft("First line\nSecond line");
  check(aligned()&&Math.abs(form.offsetHeight-resting-line)<=1,"one extra line adds only its own height");
  await capture("two-lines");
  writeDraft("Long wrapping text ".repeat(100));
  check(editor.clientHeight<=line*6&&editor.scrollHeight>editor.clientHeight,"long drafts scroll within the editor");
  writeDraft("");
  check(aligned()&&form.offsetHeight===resting,"clearing returns to original height");
}

let phase="startup",checks=0;
const results={size:[innerWidth,innerHeight],frames:[],models:[],errors:[],hidden:0};
document.addEventListener("visibilitychange",()=>{if(document.hidden)results.hidden++;});
addEventListener("error",e=>results.errors.push(e.message));
addEventListener("unhandledrejection",e=>results.errors.push(String(e.reason)));
function check(condition,label){
  if(!condition)throw Error(phase+" / "+label);
  checks++;
}
// The limit only ends a wait that hangs.
async function until(label,condition,timeout=45000){
  // WebKit suspends frame callbacks while a window is occluded. Measure the
  // active timeout and report a separate failure if the window stays hidden.
  let last=performance.now(),remaining=timeout;
  const deadline=last+timeout+60000;
  while(document.hidden||!await condition()){
    const now=performance.now();
    if(now>=deadline)throw Error(phase+" / window unavailable during "+label);
    if(!document.hidden)remaining-=now-last;
    if(remaining<=0)throw Error(phase+" / waiting for "+label);
    last=now;
    await pause(32);
  }
  checks++;
}
// A card that just appeared ignores a press, so press until it took one.
const press=(root,name)=>until(name+" pressed",()=>{
  const node=button($(root),name);
  node?.click();
  return !node||node.disabled;
});
const key=(key,opts={})=>document.dispatchEvent(new KeyboardEvent("keydown",{key,...opts,bubbles:true,cancelable:true}));
const workers=()=>all("#tree .node[data-state]:not([data-key=lead])")
const transcript=()=>$("messages").textContent;
const idle=()=>$("composer").getAttribute("aria-busy")==="false";
const ended=status=>{
  const end=all(".turn-end").at(-1);
  return end.dataset.status===status?end.parentElement.textContent:"";
};
const canSend=()=>$("composer").dataset.ready==="true";
const enter=()=>$("message").dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true,cancelable:true}));
async function send(text){
  phase=text+" in "+$("model").value;
  check(idle(),"previous turn ended");
  writeDraft(text);
  check(canSend(),"send enabled");
  // A local client may finish a whole turn before the next timer fires.
  let started=false;
  const observer=new MutationObserver(()=>{if(!idle())started=true;});
  observer.observe($("composer"),{attributes:true,attributeFilter:["aria-busy"]});
  enter();
  try{await until("busy",()=>started||!idle());}finally{observer.disconnect();}
}
async function fresh(){
  writeDraft("/restart");
  enter();
  // Only what the restart cleaned up may be there already.
  await until("empty session",()=>$("chat").classList.contains("empty")&&idle()&&["",$("receipt").textContent].includes(transcript()));
}
async function demo(model){
  if(model){
    $("settings").click();
    check($("preferences").open,"settings visible");
    const before=answered.route||0;
    $("model").value=model;
    $("model").dispatchEvent(new Event("change",{bubbles:true}));
    await until("the model is kept",()=>answered.route>before);
    $("preferences").close();
    check($("model").value===model,"provider selected");
  }
  await send("demo");
  if($("outline").hidden)$("sidebar-toggle").click()
  await until("live roster",()=>workers().length===3&&visible($("tree")))
  check(workers().every(node=>node.querySelector(".row1").textContent&&node.getAttribute("aria-label")),"worker details")
  await until("readable workers",()=>workers().length===3&&workers().every(node=>{
    const face=node.querySelector(".face"), name=node.querySelector(".row1")
    return face.clientWidth>0&&(!visible(name)||name.clientWidth>0&&name.scrollHeight<=name.clientHeight+1);
  }),2500);
  check(new Set(workers().map(node=>node.dataset.family)).size===3,"worker variation");
  workers()[0].click()
  const card=$("card")
  await until("worker card with estimate",()=>visible(card)&&card.textContent.includes("Est. $"));
  await capture("worker-card");
  key("Escape");
  check(!visible(card)&&!idle(),"escape closes the card before it stops a turn")
  $("sidebar-toggle").click()
  check($("outline").hidden,"sidebar collapses during a turn")
  if(innerWidth>=820)$("sidebar-toggle").click()
  $("message").focus()
  await until("progress ticker",()=>visible($("thinking"))&&$("operation").textContent);
  await until("partial text during turn",()=>!idle()&&transcript().includes("slugify"));
  await capture("stream-"+$("model").value.replaceAll(".","-"));
  const ticker=$("thinking"), messages=$("messages").getBoundingClientRect();
  const indicator=ticker.getBoundingClientRect();
  check(ticker.previousElementSibling===$("messages") && indicator.top>=messages.bottom-1 &&
    indicator.top<=messages.bottom+2 && Math.abs(indicator.left-messages.left)<1,"ticker follows output");
  await until("ticker stays in view after reflow",()=>visible(ticker) &&
    ticker.getBoundingClientRect().bottom<=$("transcript").getBoundingClientRect().bottom+1,1000);
  const leaf=ticker.querySelector("svg");
  const reduced=matchMedia("(prefers-reduced-motion: reduce)").matches;
  check(reduced ? !leaf.getAnimations().length : leaf.getAnimations().some(a=>
    a.playState==="running" && a.effect.getTiming().iterations===Infinity),"live leaf respects motion setting");
  check(!document.querySelector("#composer button,#composer select,#steer,#stop,#send"),"keyboard only composer while running");
  for(const id of ["transcript","dock","composer"]){
    check($(id).scrollWidth<=$(id).clientWidth+2,"no horizontal overflow in "+id);
  }
  if(!model)await until("plan + tools",()=>all(".plan .step").length===2 && all(".tool").length===2);
  await until("turn complete",idle);
  check(!visible(ticker),"ticker rests after completion");
  check($("chat-error").hidden,"no driver error");
  check(all(".assistant table").length===1&&all(".assistant pre").length===1,"one code block and table");
  const table=document.querySelector(".assistant table"), scroll=table.parentElement;
  check(table.offsetWidth<scroll.clientWidth,"short table keeps its natural width");
  const cell=table.querySelector("td"), original=[...cell.childNodes], range=document.createRange();
  const lines=()=>{range.selectNodeContents(cell);return range.getClientRects().length;};
  cell.textContent="Words wrap inside the available space. ".repeat(12);
  check(lines()>1&&scroll.scrollWidth<=scroll.clientWidth+1,"table prose wraps");
  cell.textContent="unbroken".repeat(40);
  check(scroll.scrollWidth>scroll.clientWidth,"wide table scrolls");
  check(lines()===1,"long word stays on one line");
  cell.replaceChildren(...original);
  check(transcript().split("Slug tests passed").length===2&&!/wrong turn|late duplicate/.test(transcript()),"no repeated answer");
  check(all(".turn-end[data-status=completed]").length===1&&transcript().includes("↑"),"completion and usage");
  const name=all(".assistant").at(-1).getAttribute("aria-label");
  check(name!=="Fern"&&$("model").selectedOptions[0].text.includes(name),"answer model");
  check(!$("dock").contains($("model"))&&!$("dock").contains($("settings")),"routing stays in settings");
  results.models.push(name);
  key("o",{ctrlKey:true});
  check(all("#messages details").length>0&&all("#messages details").every(node=>node.open),"expand tools");
  if(!model){
    const [read,run]=all(".tool");
    check(all(".tools > summary svg").length>0 && all(".tool > summary svg").length===2,"tool symbols");
    check(read.querySelector("svg path").getAttribute("d")!==run.querySelector("svg path").getAttribute("d"),"distinct read and command icons");
    const tools=document.querySelector(".tools > summary")
    check(tools.title.includes("src/slug.py") && tools.querySelector(".leaf-toggle"),"tool target and leaf on group")
    if(visual){read.scrollIntoView({block:"center"});await capture("expanded-tools");}
    check(read.textContent.includes("src/slug.py") && read.textContent.includes("900 ms"),"reported target and duration");
    check(run.textContent.includes("Exit code0") && run.textContent.includes("Run command"),"command exit code");
    read.querySelector("summary").click();
    check(!read.open && run.open && run.closest(".tools").open,"independent tool disclosure");
    read.querySelector("summary").click();
    if(visual)$("transcript").scrollTop=$("transcript").scrollHeight;
  }
  key("o",{ctrlKey:true});
  check(all("#messages details").every(node=>!node.open),"collapse tools");
  await until("frame benchmark",()=>all(".frame-stats").length===1,60000);
  results.frames.push(all(".frame-stats")[0].textContent);
}
async function formats(){
  await send("formats");
  await until("formatted answer",()=>idle()&&all(".equation math").length===1);
  const answer=all(".assistant").at(-1);
  check(answer.querySelector("li li .fern-link")?.textContent==="tools.json:83-97","short file link");
  check(answer.querySelector("hr") && answer.querySelector("input:checked"),"divider and checklist");
  check(!answer.textContent.includes("file:///") && !answer.textContent.includes("\x1b"),"source URL and escapes hidden");
  check(answer.querySelector(".added")?.textContent==="+new" && answer.querySelector(".removed"),"patch lines");
  check(answer.querySelector("pre code").textContent.includes('\n  "passed": 38'),"formatted JSON");
  check($("transcript").scrollWidth<=$("transcript").clientWidth+2,"formatted output fits");
  answer.querySelector("blockquote .fern-link").click();
  check($("reference").open && $("reference").textContent.includes("example.org/guide"),"confirm before external navigation");
  $("reference").querySelector("button").click();
  await send("json");
  await until("raw JSON",idle);
  const json=all(".assistant").at(-1);
  check(json.querySelector("pre code")?.textContent.includes("12345678901234567890")&&!json.querySelector("b"),"lossless inert JSON");
}
const NOTE="Use pnpm for package installs.";
async function memory(body){
  const {workspace}=await invoke("chat_info");
  return invoke("local_data",{workspace,area:"memory",body});
}
// What the person says and saves, and where Personalization shows it.
async function keeps(){
  phase="Personalization";
  const panel=$("learning"), listed=text=>[...panel.querySelectorAll("li")].some(row=>visible(row)&&row.textContent.includes(text));
  $("settings").click();$("learning-panel").open=true;
  for(const [name,setting] of [["Recall notes","recall"],["Learn from","learning"]]){
    const box=()=>[...panel.querySelectorAll("label")].find(label=>label.textContent.startsWith(name)).querySelector("input");
    await until(name+" shown",()=>visible(box()));
    if(!(await memory({op:"list"}))[setting])box().click();
    await until(name+" on",async()=>(await memory({op:"list"}))[setting]&&box().checked);
  }
  $("preferences").close();
  await send("Use uv instead of pip.");
  await until("the correction is saved",()=>idle()&&$("receipt").textContent.includes("Saved a correction locally"));
  $("settings").click();
  await until("the correction in Personalization",()=>panel.textContent.includes("Heard, but not suggested (1)"));
  [...panel.querySelectorAll("summary")].find(node=>node.textContent.startsWith("Heard")).click();
  await until("its words",()=>listed("uv instead of pip"));
  check(!listed(NOTE),"no note yet");
  panel.querySelector("textarea").value=NOTE;
  button(panel,"Save note").click();
  await until("the note in the list",()=>listed(NOTE)&&panel.textContent.includes("Saved."));
  await capture("personalization");
  $("learning-panel").open=false;$("preferences").close();
}
async function recallProbe(saved){
  phase="local recall with "+$("model").value;
  if(!saved){
    await memory({op:"settings",learning:true,recall:true});
    await memory({op:"save",scope:"workspace",text:NOTE});
  }
  // The page asks for notes a moment after the last key.
  const looked=async text=>{
    const before=answered.recall||0;
    writeDraft(text);
    await until("the search for notes",()=>answered.recall>before);
  };
  await looked("Summarize the meeting");
  check($("recall").hidden,"unrelated question adds no context");
  writeDraft("install a package");
  await until("relevant note appears",()=>visible($("recall")));
  const group=$("recall").querySelector("details");group.open=true;
  const toggle=group.querySelector("input");
  await capture("recall");
  check(!toggle.checked && group.textContent.includes("pnpm"),"nothing selected by default");
  toggle.click();
  check(group.querySelector("summary").textContent.includes("tokens"),"context cost is visible");
  enter();
  await until("explicit note on provider wire",()=>idle()&&transcript().includes("Selected pnpm"));
  const receipt=document.querySelector(".note-receipt");
  check(!!receipt,"chat has a recall receipt");
  receipt.open=true;
  receipt.querySelector("button").click();
  await until("user can rate a recalled note",()=>receipt.textContent.includes("Marked helpful"));
  await looked("install another package");
  check($("recall").hidden,"no repeated injection in the same conversation");
  writeDraft("");
  const totals=await memory({op:"impact"});
  if(visual){
    $("settings").click();$("learning-panel").open=true;
    await until("impact totals visible",()=>$("memory-impact").textContent.includes("1 of 1"));
    $("memory-impact").scrollIntoView({block:"center"});
  }
  await capture("impact");
  if(visual){$("learning-panel").open=false;$("preferences").close();}
  check(totals.weeks[0].included===1&&totals.weeks[0].helpful===1&&totals.weeks[0].estimated_added_tokens<=300,"one rated inclusion in budget");
  await memory({op:"reset",scope:"all"});
}
async function drop(){
  const canvas=document.createElement("canvas");
  canvas.width=canvas.height=8;
  const brush=canvas.getContext("2d");brush.fillStyle="seagreen";brush.fillRect(0,0,8,8);
  const blob=await new Promise(resolve=>canvas.toBlob(resolve,"image/png"));
  const dataTransfer=new DataTransfer();
  dataTransfer.items.add(new File([blob],"fixture.png",{type:"image/png"}));
  const event=new DragEvent("drop",{dataTransfer,bubbles:true,cancelable:true});
  $("message").dispatchEvent(event);
  return event;
}
async function sendImage(){
  await drop();
  await until("image ready",()=>!!$("attachments").querySelector("img")&&canSend());
  enter();
  await until("provider received image-only message",()=>idle()&&transcript().includes("Saw 1 image"));
  check(!$("attachments").querySelector("img"),"sent image released");
  check(!JSON.stringify(localStorage).includes("base64,"),"no image in local storage");
}
async function startup(){
  await until("composer initialization",()=>$("message")?.onkeydown);
  let frames=0;
  requestAnimationFrame(()=>{frames++;requestAnimationFrame(()=>frames++);});
  await until("visible animation frames",()=>!document.hidden&&frames===2);
  await until("idle tree",()=>!workers().length&&$("tree").textContent.includes("No tasks yet"))
  await until("a new session with Opus",()=>$("model").value==="claude-opus-5-6")
  for(const folder of ["other","site"]){
    check(await invoke("fixture_launch",{folder}),"a second launch ends well");
    await until("its folder in the empty session",()=>$("subject").textContent===folder&&$("folder").title.endsWith("/"+folder));
  }
  $("settings").click();
  for(const id of ["connections-panel","learning-panel","permissions-panel","history-panel"]){
    check(visible($(id)),"settings includes "+id);
  }
  for(const mode of ["light","dark","system"]){
    $("appearance").value=mode;
    $("appearance").dispatchEvent(new Event("change",{bubbles:true}));
    check($("appearance").value===mode,"theme "+mode);
    const expected=mode==="system"?(matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light"):mode;
    check(document.documentElement.dataset.appearance===expected,"theme applies "+mode);
  }
  if(visual){
    for(const id of ["connections-panel","permissions-panel","history-panel"]){
      $(id).open=true;
      await pause(240);
      $(id).scrollIntoView({block:"start"});
      await capture(id);
      $(id).open=false;
    }
    $("preferences").scrollTop=0;
  }
  for(const id of ["model","effort"]){
    const label=document.querySelector("#"+id+" + .picker span");
    check(label.clientWidth>0 && label.scrollWidth<=label.clientWidth+1,id+" selection fully readable");
  }
  if(navigator.platform.includes("Mac")){
    const group=$("dock-icon");
    await until("Mac Dock choices",()=>visible(group));
    for(const mode of ["dark","light","system"]){
      group.querySelector('[value="'+mode+'"]').click();
      await until("Dock icon updated",()=>!group.disabled);
      check(await invoke("dock_icon",{mode:null})===mode,"saved "+mode+" icon");
    }
  } else check($("dock-icon").hidden,"no Mac-only choices");
  $("preferences").close();
  await capture("composer");
  check(!$("composer").querySelector("button,select"),"only the editor in an empty session");
  await checkComposer();
  writeDraft("choose a route");
  $("settings").click()
  await capture("choose-model");
  check([...$("model").options].find(row=>row.text.includes("Claude Code")).value==="claude-opus-5-6","Opus first for Claude");
  // The next choice waits for this one, because each goes to the daemon on its own.
  const choose=async name=>{
    const before=answered.route||0;
    if(!visible($("picker-list")))document.querySelector("#model + .picker").click();
    all(".picker-option").find(row=>row.textContent.includes(name)).click();
    await until(name+" chosen",()=>answered.route>before);
  };
  document.querySelector("#model + .picker").click();
  await until("routing picker is usable",()=>visible($("picker-list")));
  check(all(".picker-option").every(row=>row.textContent.endsWith(" default")),"model effort defaults");
  await choose("Luna");
  check($("effort").value==="high","Luna catalog effort");
  document.querySelector("#effort + .picker").click();
  check(all(".picker-option").filter(row=>row.textContent.includes("Default")).map(row=>row.textContent).join()==="High · Default","one marked effort");
  document.querySelector("#effort + .picker").click();
  await choose("Sonnet");
  check($("model").value==="claude-sonnet-5-6"&&$("effort").value==="medium","Claude 5.6 default effort");
  await choose("Astra 6.3");
  $("preferences").close()
  check($("message").value==="choose a route"&&idle(),"choosing the model preserves a draft")
  writeDraft("");
  const dropped=await drop();
  await until("dropped image preview",()=>$("attachments").querySelector("img"));
  await capture("drop");
  check(dropped.defaultPrevented,"file drop cannot navigate");
  const remove=[...$("attachments").querySelectorAll("button")].find(button=>
    /remove/i.test(button.title+" "+button.getAttribute("aria-label")+" "+button.textContent));
  check(!!remove,"attachment removal control");
  remove.click();
  await until("attachment removed",()=>!$("attachments").querySelector("img"));
}
async function codex(){
  await sendImage();
  await invoke("fixture_launch",{folder:"other"});
  await until("the session keeps its folder",()=>$("receipt").textContent.includes("Run /restart to change the folder"));
  check($("subject").textContent==="site","same folder after the first message");
  await keeps();
  await recallProbe(true);
  await fresh();
  await demo(null);
  await until("finished workers leave the stage",()=>!workers().length);
  if($("outline").hidden)$("sidebar-toggle").click()
  $("all-done").click()
  check(all("#tree .node[data-state=done]").length===3,"all three workers in Finished")
  $("all-done").click()
  if(innerWidth<820)$("sidebar-toggle").click()
  $("settings").click();$("history-panel").open=true;
  const logged=()=>$("history-results").textContent;
  await until("the turn in the Event log",()=>["message.sent","tool.started","tool.finished"].every(kind=>logged().includes(kind)));
  check(!/slugify|src\/slug\.py/.test(logged()),"no text or path in the Event log");
  $("history-export").click();
  const state=()=>$("history-status").textContent;
  await until("the export",()=>/^Exported \d+ events\.$/.test(state()));
  const file=await invoke("fixture_exported"), rows=file.trim().split("\n").map(row=>JSON.parse(row));
  check(state()==="Exported "+rows.length+" events."&&rows.some(row=>row.kind==="tool.finished"),"every event in the file");
  check(!/slugify|src\/slug\.py/.test(file),"no text or path in the file");
  $("history-delete").click();
  check($("erase-history").open,"ask before erasing");
  const closed=new Promise(done=>$("erase-history").addEventListener("close",done,{once:true}));
  button($("erase-history"),"Cancel").click();
  await closed;
  const searches=answered.search;
  $("history-search").requestSubmit();
  await until("the Event log again",()=>answered.search>searches&&/ events$/.test(state()));
  check(!answered.delete&&logged().includes("message.sent"),"Cancel erases nothing");
  $("history-delete").click();
  button($("erase-history"),"Delete workspace events").click();
  await until("an empty Event log",()=>state()==="No matching events."&&!logged());
  $("history-panel").open=false;$("preferences").close();
  await send("connector");
  await until("exact connector request",()=>idle()&&$("handoffs").textContent.includes("get_issue"));
  await capture("handoff");
  check($("handoffs").textContent.includes("abc")&&$("handoffs").textContent.includes("Claude Code"),"handoff scope");
  await press("handoffs","Decline");
  await until("declined request stays local",()=>$("handoffs").hidden&&transcript().includes("was declined"));
  check(idle()&&!$("outbox").textContent.includes("Handoff update"),"no cross-client auto send");
  await capture("declined");
  await send("connector");
  await until("the declined call again",()=>idle()&&$("handoffs").textContent.includes("You declined this same call"));
  await press("handoffs","Allow Claude Code once");
  const reply=()=>all(".handoff-result").at(-1);
  await until("the call in the other client",()=>reply()?.textContent.includes("> Issue abc is open."));
  check(reply().textContent.includes("ran fixture · get_issue once")&&idle()&&all(".user").length===3,"the reply waits for review");
  await capture("handoff-result");
  button(reply(),"Send update to Codex").click();
  await until("the reviewed reply in Codex",()=>idle()&&transcript().includes("Read the handoff update."));
  await formats();
  for(const allow of [false,true]){
    await send("approve");
    await until("computer use approval",()=>visible($("prompt-box")));
    check($("prompt-box").textContent.includes("simulated action"),"computer use scope");
    document.querySelector(allow?"#prompt-box .positive":"#prompt-box button").click();
    await until("computer use decision",idle);
    check(transcript().includes(allow?"Fixture accept":"Fixture decline"),"scoped approval honored");
    check(!visible($("prompt-box")),"prompt dismissed");
  }
  await send("multiline");
  const prompt=$("prompt-box");
  await until("multiline command review",()=>visible(prompt));
  const script=prompt.querySelector("pre");
  check(script.textContent==="gh pr create --title 'Demo' --body '## Checks\n\n"+"- Test the release\n".repeat(12)+"- Last line'","no lost command text");
  check(!prompt.querySelector(".session")&&prompt.scrollTop===0,"one-time script starts at the top");
  check(prompt.scrollHeight>prompt.clientHeight&&script.scrollWidth<=script.clientWidth+1,"scroll to read every line");
  await capture("multiline");
  if(visual){
    const mode=$("appearance");
    for(const value of ["light","dark","system"]){
      mode.value=value;
      mode.dispatchEvent(new Event("change",{bubbles:true}));
      if(value!=="system")await capture("approval-"+value);
    }
  }
  prompt.scrollTop=prompt.scrollHeight;
  await capture("multiline-end");
  prompt.querySelector(".positive").click();
  await until("one script accepted",()=>idle()&&transcript().includes("Script decision accept"));
  await send("blocked");
  await until("hidden characters rejected",()=>idle()&&transcript().includes("Script decision cancel"));
  check(!visible(prompt)&&!$("chat-error").textContent.includes("unsafe"),"hidden command never displayed");
  await capture("blocked");
  await send("burst");
  await until("ten matching approvals",()=>$("prompt-box").textContent.includes("Allow all 10 once"));
  await capture("burst");
  await press("prompt-box","Allow all 10 once");
  await until("ten separate native responses",()=>idle()&&transcript().includes("All ten requests answered once."));
  for(const accept of [false,true]){
    await send("review");
    await until("command approval",()=>visible($("prompt-box")));
    check($("prompt-box").textContent.includes("python3 -m unittest")&&transcript().includes("Awaiting decision"),"command scope");
    document.querySelector(accept?"#prompt-box .positive":"#prompt-box button").click();
    await until("decision complete",idle);
    check(transcript().includes(accept?"3 tests passed":"skipped the test run"),"decision honored");
  }
  await send("review");
  await until("approval holds queue",()=>visible($("prompt-box")));
  const editor=$("message");
  check(!editor.readOnly&&!idle(),"composer stays writable during approval");
  editor.value="retry";
  editor.dispatchEvent(new Event("input",{bubbles:true}));
  editor.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true,cancelable:true}));
  await until("queued follow-up visible",()=>$("outbox").textContent.includes("retry"));
  await until("queued controls visible during approval",()=>{
    const edit=document.querySelector('#outbox button[aria-label="Edit follow-up 1"]');
    if(!visible(edit))return false;
    const rect=edit.getBoundingClientRect();
    return document.elementFromPoint(rect.left+rect.width/2,rect.top+rect.height/2)===edit;
  });
  await capture("queued");
  document.querySelector('#outbox button[aria-label="Edit follow-up 1"]').click();
  const draft=document.querySelector("#outbox textarea");
  await until("the daemon holds the message for editing",()=>visible(draft));
  check(visible(draft)&&draft.value==="retry"&&visible(prompt),"edit leaves approval pending");
  draft.value="keep my original queue";
  draft.dispatchEvent(new Event("input",{bubbles:true}));
  draft.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true,cancelable:true}));
  await until("canceled editing",()=>!visible(draft)&&$("outbox").textContent.includes("retry"));
  check(!idle(),"cancel editing without stopping");
  check(visible($("prompt-box")),"queue does not interrupt the decision");
  document.querySelector("#prompt-box .positive").click();
  await until("queued turn started",()=>$("operation").textContent.includes("Retry")||$("operation").textContent.includes("retry"));
  await until("queued turn completed",idle);
  await send("hold");
  await until("partial",()=>transcript().includes("Checking 🌿")&&!idle());
  editor.value="Refine the example";
  editor.dispatchEvent(new Event("input",{bubbles:true}));
  editor.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true,cancelable:true}));
  await until("acknowledged and included steer",()=>$("outbox").hidden&&transcript().includes("Refine the example"));
  await capture("steered");
  check(!idle()&&transcript().split("Refine the example").length===2,"no interruption or duplicate steering");
  key("Escape");
  await until("stopped",idle);
  await capture("stopped");
  check(transcript().includes("Checking 🌿")&&transcript().includes("Stopped after"),"partial kept");
  all(".turn-end button").filter(b=>b.textContent.includes("Restore")).at(-1).click();
  check($("message").value==="hold","prompt restored");
  await send("retry");
  await until("retry progress",()=>$("operation").textContent.includes("Retrying"));
  await until("retry failed",idle);
  await capture("retry");
  check(ended("failed").includes("still busy"),"retry failure shown");
  await send("fail");
  await until("failed",idle);
  await capture("failed");
  check(ended("failed").includes("Fixture turn failed"),"failure shown");
  await send("malformed");
  await until("bad stream",idle);
  await capture("disconnected");
  check(ended("failed").includes("Invalid Codex response"),"transport failure shown");
  $("settings").click();$("advanced").open=true;$("diagnostics").click();
  await until("persisted failure details",()=>$("error-list").textContent.includes("provider error"));
  check(!$("error-list").textContent.includes("Fixture turn failed"),"no raw message recorded");
  $("errors").close();$("preferences").close();
  await send("json");
  await until("a new client process",idle);
  check(transcript().includes("12345678901234567890")&&!transcript().includes("Resumed fixture"),"the thread goes on without its history twice");
  await send("hold");
  await until("a reply to interrupt",()=>!idle()&&all(".assistant").at(-1).textContent.includes("Checking 🌿"));
  $("replace").click();
  await until("the stopped client",()=>idle()&&transcript().includes("Codex was stopped."));
  await send("json");
  await until("the next message starts the client again",idle);
  check(ended("completed"),"a turn after the restart");
  await fresh();
}
// The one session whose agent is real: Fern starts it, it works in its own worktree and it asks.
async function crew(){
  window.realCrew=true;
  await fresh();
  await send("crew");
  if($("outline").hidden)$("sidebar-toggle").click();
  const agent=()=>document.querySelector('#tree .node[data-id="w1"]');
  await until("the agent",()=>agent()?.textContent.includes("Fix the greeting"));
  await until("its question in the conversation",()=>idle()&&$("question").textContent.includes("Which name goes into the greeting?"));
  check(agent().dataset.state==="waiting","the agent waits");
  check(all(".crew-cause").at(-1).textContent.includes("question"),"the turn says who started it");
  await capture("question");
  writeDraft("/restart");
  enter();
  await until("no restart while an agent works",()=>visible($("blocked")));
  const held=button($("blocked"),"Fix the greetingwaiting for an answer");
  check(!!held&&transcript().includes("An agent fixes the greeting."),"the reason names the agent and the session stays");
  await capture("restart-refused");
  held.click();
  await until("its card",()=>visible($("card"))&&$("card").textContent.includes("Fix the greeting"));
  await until("its changes",()=>visible($("changes")));
  $("changes").click();
  const viewer=$("viewer"), lines=kind=>[...viewer.querySelectorAll(kind)].map(node=>node.textContent).join();
  await until("the changed file",()=>visible(viewer)&&viewer.querySelector('.viewer-file[data-path="greeting.txt"][data-agent="w1"]'));
  await until("its diff",()=>lines('[data-sign="-"]').includes("Hello")&&lines('[data-sign="+"]').includes("Good morning"));
  check(viewer.querySelector(".viewer-name").textContent==="greeting.txt"&&!transcript().includes("Good morning"),"the diff is in the viewer");
  await capture("diff");
  $("question").querySelector("button").click();
  await until("a reply to the agent",()=>$("message").placeholder.startsWith("Reply via the Orchestrator"));
  await send("The name is Ada.");
  await until("the answer reaches the agent",()=>transcript().includes("relayed your answer to w1"));
  await until("the result",()=>idle()&&transcript().includes("The greeting is fixed."));
  check($("question").hidden&&transcript().split("The name is Ada.").length===2,"the question is settled");
  $("all-done").click();
  await until("the accepted work",()=>agent()?.querySelector(".rubric-score")?.textContent.includes("1 of 1"));
  if(viewer.hidden)$("viewer-toggle").click();
  await until("the new line in the viewer",()=>lines('[data-sign="+"]').includes("Good morning, Ada"));
  $("viewer-toggle").click();
  check(!visible(viewer),"viewer closed");
  await fresh();
  await until("the kept worktree",()=>$("receipt").textContent==="Kept 1 worktree. w1: Uncommitted changes.");
  window.realCrew=false;
}
// The daemon keeps the turn and the draft while no window is open.
async function leave(){
  await send("hold");
  await until("a partial reply",()=>transcript().includes("Checking 🌿"));
  const before=answered.draft||0;
  writeDraft("Written before the window closed");
  await until("the draft is saved",()=>answered.draft>before);
  invoke("fixture_reopen",{results:JSON.stringify({...results,checks})});
  await new Promise(()=>{});
}
async function returned(){
  phase="window opened again";
  await until("the running turn",()=>$("message")?.onkeydown&&!idle()&&transcript().includes("Checking 🌿"));
  check(all(".user").at(-1).textContent==="hold"&&$("subject").textContent==="site","the same session");
  await until("the draft",()=>$("message").value==="Written before the window closed");
  await capture("opened-again");
  writeDraft("");
  key("Escape");
  await until("stopped after the return",()=>idle()&&transcript().includes("Stopped after"));
  await fresh();
}
// Preferences is the action that waits for keys and stays on this computer. Agent View would sign in to Fern.
async function terminal(){
  phase="terminal";
  $("settings").click();$("advanced").open=true;
  check($("mode").value==="pref","Preferences first");
  $("run").click();
  const screen=()=>$("screen").querySelector(".xterm-rows")?.textContent.replaceAll("\u00a0"," ")||"";
  await until("Preferences in the terminal",()=>visible($("terminal"))&&screen().includes("› Set a default"));
  check(!visible($("dock"))&&$("terminal-note").textContent.startsWith("Interactive session"),"the terminal replaces the chat");
  const clipboardData=new DataTransfer();
  clipboardData.setData("text/plain","j");
  $("screen").querySelector("textarea").dispatchEvent(new ClipboardEvent("paste",{clipboardData,bubbles:true}));
  await until("a key arrives",()=>screen().includes("› Leave unset"));
  await capture("terminal");
  const columns=async()=>Number((await invoke("fixture_terminal")).split(" ")[1]), wide=await columns();
  check(wide>40,"the size of the window");
  $("terminal").style.width="60%";
  await until("a narrower terminal",async()=>await columns()<wide);
  $("terminal").style.width="";
  // The terminal rounds the width of a character again after each resize.
  await until("the old size",async()=>Math.abs(await columns()-wide)<=1);
  $("end-client").click();
  button($("confirm-close"),"Keep working").click();
  check(visible($("terminal")),"still open");
  $("end-client").click();
  button($("confirm-close"),"End session").click();
  await until("back in the chat",()=>!visible($("terminal"))&&visible($("dock"))&&idle());
  await until("the program is gone",async()=>!await invoke("fixture_terminal"));
}
async function claude(){
  await demo("claude-sonnet-5-5");
  await send("late-steer");
  await until("Claude final answer",()=>transcript().includes("First answer"));
  writeDraft("more");
  enter();
  await until("Claude follow-up result",()=>idle()&&transcript().includes("Second answer"));
  check($("outbox").hidden&&all(".user").at(-1).textContent==="more","late Claude input opens its own turn");
  await sendImage();
  await recallProbe();
}
// The whole way of a command: from the field through the private socket to the user's shell.
async function commands(){
  phase="commands";
  const run=line=>{writeDraft("!"+line);enter();};
  const last=()=>all(".command").at(-1), shows=(status,text)=>last()?.dataset.status===status&&last().textContent.includes(text);
  // A result opens a turn or goes into the running one.
  const answered=n=>idle()&&transcript().match(/after your command|Added the result of/g)?.length===n;
  writeDraft("!echo 'Sign in at https://example.org/device'; until [ -f go ]; do sleep 0.1; done; rm go; echo Signed in");
  check($("shell-hint").textContent.startsWith("Enter runs this on your computer, in site."),"the field says what Enter does");
  await capture("command-field");
  enter();
  await until("a link while the command waits",()=>shows("inProgress","Sign in at")&&last().querySelector(".fern-link"));
  check(idle(),"no turn runs yet");
  await capture("command-running");
  const waits=last();
  run("touch go");
  await until("the end of both commands",()=>all(".command").every(node=>node.dataset.status==="completed")&&waits.textContent.includes("Signed in"));
  await until("the answer",()=>answered(2));
  await capture("command-finished");
  run("ls missing");
  await until("the exit code",()=>shows("failed","Exit code")&&shows("failed","missing"));
  await until("the answer to a failure",()=>answered(3));
  await capture("command-failed");
  run("echo Watching; sleep 60; echo late");
  await until("the output",()=>shows("inProgress","Watching"));
  key("Escape");
  await until("the stop",()=>shows("interrupted","Stopped"));
  await capture("command-stopped");
  check(answered(3)&&!last().querySelector("pre").textContent.includes("late"),"nothing goes on after a stop");
}
async function antigravity(){
  await demo("gemini-4-neon");
  await recallProbe();
  await drop();
  await until("image preview on unsupported client",()=>!!$("attachments").querySelector("img")&&canSend());
  enter();
  await until("clear unsupported-client message",()=>$("chat-error").textContent.includes("Antigravity"));
  await capture("unsupported");
  check(idle()&&$("attachments").querySelector("img"),"blocked image stays attached");
  await fresh();
  await terminal();
  check(innerWidth===results.size[0]&&innerHeight===results.size[1],"fixture kept its requested size");
  check(results.errors.length===0,"no page exceptions");
}
// The client is fixed after the first message, so each one gets its own session.
async function suite(){
  const before=JSON.parse(await invoke("fixture_stage"));
  if(!before){
    await startup();
    await codex();
    await crew();
    return leave();
  }
  ({checks}=before);
  for(const list of ["frames","models","errors"])results[list].unshift(...before[list]);
  results.hidden+=before.hidden;
  await returned();
  await claude();
  await commands();
  await fresh();
  await antigravity();
}
try{await suite();}catch(error){
  results.failure=String(error);
  results.state={busy:!idle(),operation:$("operation")?.textContent,problem:$("chat-error")?.textContent,workers:workers().length,
    names:all("#tree .row1").map(n=>[n.clientWidth,n.scrollWidth,n.clientHeight,n.scrollHeight]),
    bounds:["chat","transcript","dock","composer"].map(id=>[id,$(id)?.clientWidth,$(id)?.scrollWidth]),tail:transcript().slice(-145)};
}
await invoke("fixture_done",{ok:!results.failure,summary:JSON.stringify({checks,...results})});
