// Loaded only by build-fixture.py --self-test, in an isolated copy of the app.
const $=id=>document.getElementById(id);
const all=selector=>Array.from(document.querySelectorAll(selector));
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const visible=node=>!!node?.getClientRects().length;
let phase="startup",checks=0;
const results={size:[innerWidth,innerHeight],frames:[],models:[],errors:[]};
addEventListener("error",e=>results.errors.push(e.message));
addEventListener("unhandledrejection",e=>results.errors.push(String(e.reason)));
function check(condition,label){
  if(!condition)throw Error(phase+" / "+label);
  checks++;
}
async function until(label,condition,timeout=12000){
  const deadline=performance.now()+timeout;
  while(!condition()){
    if(performance.now()>=deadline)throw Error(phase+" / waiting for "+label);
    await pause(32);
  }
  checks++;
}
const key=(key,opts={})=>document.dispatchEvent(new KeyboardEvent("keydown",{key,...opts,bubbles:true,cancelable:true}));
const workers=()=>all("#stage .worker");
const transcript=()=>$("messages").textContent;
const idle=()=>!$("send").hidden;
async function send(text){
  phase=text+" in "+$("model").value;
  check(idle(),"previous turn ended");
  $("message").value=text;
  $("message").dispatchEvent(new Event("input",{bubbles:true}));
  check(!$("send").disabled,"send enabled");
  $("send").click();
  await until("busy",()=>!idle());
}
async function fresh(){
  $("compose").click();
  await until("chat cleared",()=>!transcript()&&!visible($("garden"))&&idle());
}
async function demo(model){
  if(model){
    $("settings").click();
    check($("preferences").open,"settings visible");
    $("model").value=model;
    $("model").dispatchEvent(new Event("change",{bubbles:true}));
    $("preferences").close();
    check($("model").value===model,"provider selected");
  }
  await send("demo");
  await until("live roster",()=>workers().length===3&&visible($("garden")));
  check(workers().every(node=>[".task",".model",".speech",".cost"].every(s=>node.querySelector(s)?.textContent)),"worker details");
  check(workers().every(node=>node.querySelector(".cost").textContent.includes("$")),"estimates");
  for(const selector of [".model",".cost",".task"]){
    check(workers().every(node=>{
      const text=node.querySelector(selector);
      return text.scrollWidth<=text.clientWidth+1&&text.scrollHeight<=text.clientHeight+1;
    }),"readable worker "+selector);
  }
  check(new Set(workers().map(node=>node.dataset.theme)).size===3,"worker variation");
  await until("progress ticker",()=>visible($("thinking"))&&$("operation").textContent);
  await until("partial text during turn",()=>!idle()&&transcript().includes("slugify"));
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
  const bounds=$("stop").getBoundingClientRect();
  check(bounds.right<=innerWidth+1&&bounds.bottom<=innerHeight+1&&bounds.left>=0,"visible stop button");
  // The background gradient intentionally extends under the edge of the Garden.
  for(const id of ["transcript","dock","toolbar"]){
    check($(id).scrollWidth<=$(id).clientWidth+2,"no horizontal overflow in "+id);
  }
  if(!model)await until("plan + tools",()=>all(".plan .step").length===2 && all(".tool").length===2);
  await until("turn complete",idle);
  check(!visible(ticker),"ticker rests after completion");
  check($("chat-error").hidden,"no driver error");
  check(all(".assistant table").length===1&&all(".assistant pre").length===1,"one code block and table");
  check(transcript().split("Slug tests passed").length===2&&!/wrong turn|late duplicate/.test(transcript()),"no repeated answer");
  check(all(".turn-end[data-status=completed]").length===1&&transcript().includes("↑"),"completion and usage");
  const name=all(".assistant").at(-1).getAttribute("aria-label");
  check(name!=="Fern"&&$("settings").textContent.includes(name),"answer model");
  const label=$("settings").firstElementChild;
  check(label.scrollWidth<=label.clientWidth+1,"full model and effort");
  results.models.push(name);
  key("o",{ctrlKey:true});
  check(all("#messages details").length>0&&all("#messages details").every(node=>node.open),"expand tools");
  if(!model){
    const [read,run]=all(".tool");
    check(all(".tools > summary svg").length>0 && all(".tool > summary svg").length===2,"tool symbols");
    check(read.querySelector("svg path").getAttribute("d")!==run.querySelector("svg path").getAttribute("d"),"distinct read and command icons");
    check(read.textContent.includes("src/slug.py") && read.textContent.includes("900 ms"),"reported target and duration");
    check(run.textContent.includes("Exit code0") && run.textContent.includes("Run command"),"command exit code");
    read.querySelector("summary").click();
    check(!read.open && run.open && run.closest(".tools").open,"independent tool disclosure");
    read.querySelector("summary").click();
  }
  key("o",{ctrlKey:true});
  check(all("#messages details").every(node=>!node.open),"collapse tools");
  await until("frame benchmark",()=>all(".frame-stats").length===1);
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
async function suite(){
  await until("composer initialization",()=>$("message")?.onkeydown);
  let frames=0;
  requestAnimationFrame(()=>{frames++;requestAnimationFrame(()=>frames++);});
  await until("visible animation frames",()=>!document.hidden&&frames===2);
  check(!visible($("garden")),"no idle garden");
  $("settings").click();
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
      check(await window.__TAURI__.core.invoke("dock_icon",{mode:null})===mode,"saved "+mode+" icon");
    }
  } else check($("dock-icon").hidden,"no Mac-only choices");
  $("preferences").close();
  await demo(null);
  await until("finished workers hidden",()=>!visible($("garden"))&&!workers().length);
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
  for(const accept of [false,true]){
    await send("review");
    await until("command approval",()=>visible($("prompt-box")));
    check($("prompt-box").textContent.includes("python3 -m unittest")&&transcript().includes("Awaiting decision"),"command scope");
    document.querySelector(accept?"#prompt-box .positive":"#prompt-box button").click();
    await until("decision complete",idle);
    check(transcript().includes(accept?"3 tests passed":"skipped the test run"),"decision honored");
  }
  await send("hold");
  await until("partial",()=>transcript().includes("Checking 🌿"));
  key("Escape");
  await until("stopped",idle);
  check(transcript().includes("Checking 🌿")&&transcript().includes("Stopped after"),"partial kept");
  all(".turn-end button").find(b=>b.textContent.includes("Restore")).click();
  check($("message").value==="hold","prompt restored");
  await send("retry");
  await until("retry progress",()=>$("operation").textContent.includes("Retrying"));
  await until("retry failed",idle);
  check($("chat-error").textContent.includes("still busy"),"retry failure shown");
  await send("fail");
  await until("failed",idle);
  check($("chat-error").textContent.includes("Fixture turn failed"),"failure shown");
  await send("malformed");
  await until("bad stream",idle);
  check(!$("chat-error").hidden&&$("message").value==="malformed","transport error keeps draft");
  $("settings").click();$("advanced").open=true;$("diagnostics").click();
  await until("persisted failure details",()=>$("error-list").textContent.includes("provider error"));
  check(!$("error-list").textContent.includes("Fixture turn failed"),"no raw message recorded");
  $("errors").close();$("preferences").close();
  await fresh();
  $("recents").click();
  document.querySelector("#chat-list button").click();
  await until("resumed Codex thread",()=>idle()&&transcript().includes("Resumed fixture 🌿"));
  check(!transcript().includes("wrong turn"),"clean resumed thread");
  await fresh();await demo("claude-sonnet-5-5");
  await fresh();await demo("gemini-4-neon");
  await fresh();
  check(results.errors.length===0,"no page exceptions");
}
try{await suite();}catch(error){
  results.failure=String(error);
  results.state={busy:!idle(),operation:$("operation")?.textContent,problem:$("chat-error")?.textContent,workers:workers().length,
    bounds:["chat","transcript","dock","toolbar","stop"].map(id=>[id,$(id)?.clientWidth,$(id)?.scrollWidth]),tail:transcript().slice(-145)};
}
await window.__TAURI__.core.invoke("fixture_done",{ok:!results.failure,summary:JSON.stringify({checks,...results})});
