// Drives the page in app/ inside the real shell, with a daemon and stand-in clients. Loaded only by
// build-fixture.py --react --self-test. The screens of the new design change the selectors, not the steps.
localStorage.clear();
const {invoke}=window.__TAURI__.core;
const all=(selector,root=document)=>[...root.querySelectorAll(selector)];
const one=selector=>document.querySelector(selector);
const text=selector=>one(selector)?.textContent??"";
const button=(name,root=document)=>all("button",root).find(node=>node.textContent===name&&!node.disabled);
const field=()=>one('textarea[aria-label="Message"]');
const busy=()=>!!one("#status"), log=()=>text("#log");
const results={size:[innerWidth,innerHeight],steps:[],errors:[]};
addEventListener("error",event=>results.errors.push(event.message));
addEventListener("unhandledrejection",event=>results.errors.push(String(event.reason)));
addEventListener("securitypolicyviolation",event=>results.errors.push(event.violatedDirective+" "+event.blockedURI));

async function until(label,condition,timeout=30000){
  const end=performance.now()+timeout;
  while(!condition()){
    if(performance.now()>end)throw Error("waiting for "+label+". Status: "+text("#connection")+" "+text("#status")+" "+text("[role=alert]")+". End of the page: "+log().slice(-300));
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
  await until("can send "+words,()=>!!button("Send"));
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
    all("#approval button").at(-1)?.click();
    return !one("#approval");
  });
}

async function suite(){
  await until("connection",()=>text("#connection").startsWith("Connected")&&one("select").options.length>1);
  const codex=[...one("select").options].find(row=>row.text.includes("Astra 6.3"));
  fill(one("select"),codex.value,"change");
  await until("model",()=>one("select").value===codex.value);

  await send("demo");
  await until("text while the turn runs",()=>busy()&&log().includes("slugify"));
  await until("end of the answer",()=>!busy()&&all("#log table").length===1&&all("#log pre").length>0);
  if(log().split("Slug tests passed").length!==2)throw Error("a repeated answer");

  await send("hold");
  await until("partial reply",()=>log().includes("Checking 🌿"));
  press("Escape");
  await until("stopped turn",()=>!busy()&&log().includes("Stopped after"));

  await send("review");
  await allow();
  await until("answer after the approval",()=>!busy()&&log().includes("3 tests passed"));

  await send("!echo $((40+2)) lines");
  await until("output of the command",()=>all("[data-role=command]").at(-1)?.textContent.includes("42 lines"));
  // Its result opens a turn, in which the stand-in client asks.
  await allow();
  await until("turn after the command",()=>!busy()&&log().includes("Fixture accept"));
  await send("!echo Watching; sleep 60");
  await until("running command",()=>all("[data-role=command] pre").at(-1)?.textContent.includes("Watching"));
  await click("Stop command");
  await until("stopped command",()=>all("[data-role=command] summary").at(-1).textContent.includes("Stopped"));

  await click("New session");
  await until("empty session",()=>!busy()&&!log().includes("Watching"));

  // A message is on its way for about a second.
  const messages=new Set();
  new MutationObserver(()=>all("#messages li").forEach(node=>messages.add(node.firstChild.data))).observe(one("#messages"),{childList:true});
  await send("crew");
  await until("agent",()=>text("#agents").includes("Fix the greeting"));
  await click("Reply",()=>one('[aria-label="Question of an agent"]')??document.createElement("p"));
  await until("question of the agent",()=>!busy()&&text("#composer").includes("Which name goes into the greeting?"));
  await send("The name is Ada.");
  await until("work of the agent",()=>!busy()&&log().includes("The greeting is fixed."));
  await until("message of the agent to the lead",()=>messages.size>0);
  await click("Show finished");
  await click("Fix the greeting");
  await click("Changes");
  await until("diff of the file",()=>text("#file").includes("greeting.txt")&&text("#file").includes("Good morning, Ada"));
  press("Escape",one("#file"));

  if(!await invoke("fixture_end_daemon"))throw Error("no daemon to end");
  await until("lost connection",()=>text("#connection").startsWith("Offline"));
  await until("connection to the new daemon",()=>text("#connection").startsWith("Connected")&&log().includes("The greeting is fixed."));
  if(log().split("The greeting is fixed.").length!==2)throw Error("a repeated answer after the restart");
  await send("json");
  await until("answer of the new daemon",()=>!busy()&&log().includes("12345678901234567890"));
  if(results.errors.length)throw Error("errors on the page");
}
try{
  await suite();
  await invoke("fixture_done",{ok:true,summary:JSON.stringify(results)});
}catch(error){
  await invoke("fixture_done",{ok:false,summary:error.message+" "+JSON.stringify(results)});
}
