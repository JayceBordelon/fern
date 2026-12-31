// Drives the page that ships inside the real shell, with a daemon and stand-in clients. Loaded only by
// build-fixture.py --self-test.
localStorage.clear();
const {invoke}=window.__TAURI__.core;
// Nothing is in a root that is not on the page yet.
const all=(selector,root=document)=>root?[...root.querySelectorAll(selector)]:[];
const one=selector=>document.querySelector(selector);
const text=selector=>one(selector)?.textContent??"";
const button=(name,root=document)=>all("button",root).find(node=>(node.getAttribute("aria-label")??node.textContent)===name&&!node.disabled);
const field=()=>one("#message");
const busy=()=>!!button("Stop"), log=()=>text(".column");
const results={size:[innerWidth,innerHeight],steps:[],errors:[]};
addEventListener("error",event=>results.errors.push(event.message));
addEventListener("unhandledrejection",event=>results.errors.push(String(event.reason)));
addEventListener("securitypolicyviolation",event=>results.errors.push(event.violatedDirective+" "+event.blockedURI));

async function until(label,condition,timeout=30000){
  const end=performance.now()+timeout;
  while(!condition()){
    if(performance.now()>end)throw Error("waiting for "+label+". The page: "+document.body.innerText.slice(-600));
    await new Promise(resolve=>setTimeout(resolve,16));
  }
  results.steps.push(label);
}
// React hears only of a value that was set past its own setter.
function fill(node,value,kind){
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node),"value").set.call(node,value);
  node.dispatchEvent(new Event(kind,{bubbles:true}));
}
const press=(key,node=document)=>node.dispatchEvent(new KeyboardEvent("keydown",{key,bubbles:true,cancelable:true}));
async function send(words){
  fill(field(),words,"input");
  await until("can send "+words,()=>one("button[aria-label=Send]")?.dataset.ready==="true");
  press("Enter",field());
  await until("sent "+words,()=>field().value===""&&log().includes(words.replace(/^!/,"")));
}
const click=async(name,root)=>{
  await until(name,()=>!!button(name,root?.()));
  button(name,root?.()).click();
};

async function allow(){
  await until("approval",()=>!!one("#approval"));
  // A card that just appeared ignores a press.
  await until("allowed",()=>{
    one("#approval [type=submit]")?.click();
    return !one("#approval");
  });
}

const lost="Lost the connection to the daemon.";

async function suite(){
  await until("connection",()=>one(".pick")&&!text(".pick").includes("Choose a model"));
  one(".pick").click();
  const codex=()=>all("[role=menuitemradio]").find(node=>node.textContent.includes("Astra 6.3"));
  await until("menu with the models",codex);
  codex().click();
  press("Escape",one("[role=menu]"));
  await until("model",()=>text(".pick").includes("Astra 6.3")&&!one("[role=menu]"));

  await send("demo");
  await until("text while the turn runs",()=>busy()&&log().includes("slugify"));
  await until("end of the answer",()=>!busy()&&all(".reply table").length===1&&all(".reply pre").length>0);
  if(log().split("Slug tests passed").length!==2)throw Error("a repeated answer");

  await send("hold");
  await until("partial reply",()=>log().includes("Checking 🧭"));
  press("Escape");
  await until("stopped turn",()=>!busy()&&log().includes("Stopped after"));

  await send("review");
  await allow();
  await until("answer after the approval",()=>!busy()&&log().includes("3 tests passed"));

  const command=()=>all(".command").at(-1)?.textContent??"";
  await send("!echo $((40+2)) lines");
  await until("output of the command",()=>command().includes("42 lines"));
  // Its result opens a turn, in which the stand-in client asks.
  await allow();
  await until("turn after the command",()=>!busy()&&log().includes("Fixture accept"));
  await send("!echo Watching; sleep 60");
  await until("running command",()=>all(".command pre").at(-1)?.textContent.includes("Watching"));
  await click("Stop command");
  await until("stopped command",()=>command().includes("Stopped"));

  await until("end of the turn",()=>!busy());
  fill(field(),"/restart","input");
  await until("command to start over",()=>!!one(".commands [role=option]"));
  press("Enter",field());
  await until("empty chat",()=>!!one(".start")&&!log().includes("Watching"));

  // A message is on its way for about a second.
  let letters=0;
  new MutationObserver(()=>{letters+=all(".letters > *").length}).observe(document.body,{childList:true,subtree:true});
  await send("crew");
  await until("agent",()=>text(".agents").includes("Fix the greeting"));
  await until("question of the agent",()=>!busy()&&all(".ask").some(node=>node.textContent.includes("Which name goes into the greeting?"))&&field().placeholder==="Answer Fix the greeting");
  await send("The name is Ada.");
  await until("work of the agent",()=>!busy()&&log().includes("The greeting is fixed."));
  if(!letters)throw Error("no message of the agent to the Orchestrator");
  await until("line with the finished agent",()=>text(".settled").includes("1 agent finished"));
  await click("Fix the greeting",()=>one(".settled"));
  await until("report of the agent",()=>!!button("Open in Zed",one(".report")));

  // The screens leave the chat and the message in it as they are.
  const draft="A draft that stays";
  const back=async from=>{
    press("Escape");
    await until("chat after "+from,()=>!one(".screen")&&field()?.value===draft);
  };
  fill(field(),draft,"input");
  await click("Settings");
  for(const [tab,content] of [["Settings",/Stop Heldout/],["Personalization",/Notes/],["History",/[1-9]\d* events/],["Connections",/Codex/]]){
    await click(tab,()=>one(".tabs"));
    await until(tab,()=>text(".sheet h1")===tab&&content.test(text(".sheet"))&&!text(".sheet").includes("Loading…"));
  }
  await back("the screens");
  // The stand-in for Zed takes only a folder that is there.
  await click("Open in Zed",()=>one(".report"));
  await click("Open in Zed",()=>one(".bar"));
  await new Promise(done=>setTimeout(done,500));
  if(/Zed|folder/.test(text(".notice[data-kind=error]")))throw Error(text(".notice[data-kind=error]"));
  fill(field(),"","input");

  if(!await invoke("fixture_end_daemon"))throw Error("no daemon to end");
  await until("lost connection",()=>document.body.textContent.includes(lost));
  await until("connection to the new daemon",()=>!document.body.textContent.includes(lost)&&log().includes("The greeting is fixed."));
  if(log().split("The greeting is fixed.").length!==2)throw Error("a repeated answer after the restart");
  await send("json");
  await until("answer of the new daemon",()=>!busy()&&log().includes("12345678901234567890"));

  // The closed chat can be read, and the open one is not among the earlier ones.
  await click("Settings");
  await click("History",()=>one(".tabs"));
  await click("Earlier chats");
  const found=words=>all(".earlier-chat").find(node=>node.textContent.startsWith(words));
  await until("earlier chats",()=>found("demo")&&!found("crew"));
  found("demo").click();
  await until("earlier chat",()=>log().includes("3 tests passed")&&!field());
  await click("Back to the open chat");
  await until("open chat",()=>!!field()&&log().includes("The greeting is fixed."));
  if(results.errors.length)throw Error("errors on the page");
}
try{
  await suite();
  await invoke("fixture_done",{ok:true,summary:JSON.stringify(results)});
}catch(error){
  await invoke("fixture_done",{ok:false,summary:error.message+" "+JSON.stringify(results)});
}
