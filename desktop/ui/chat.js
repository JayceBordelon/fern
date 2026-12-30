import {createHandoffs} from "./handoff.js";
import {createApprovals} from "./approvals.js";
import {initHistory} from "./history.js";
import {initRecall} from "./recall.js";
import {initMemory} from "./memory.js";
import {initTheme} from "./theme.js";
import {initConnections,observeConnections} from "./connections.js";
import {initImages} from "./images.js";
import {createFollowups,composing} from "./followups.js";
import {Timeline} from "./timeline.js";
import {promptKeys} from "./commands.js";
import {viewerLink} from "./markdown.js"
import {initSignIn} from "./sign-in.js";
import {setupConsole,efforts,setOptions,sync,follow} from "./console.js"
import {adopt,adoptRoute} from "./adopt.js"

const $=id=>document.getElementById(id);
const text=(tag,value,cls)=>{
  const node=document.createElement(tag);
  node.textContent=value??"";
  if(cls)node.className=cls;
  return node;
};
const box=$("prompt-box"), message=$("message"), model=$("model"), effort=$("effort");
const error=reason=>{
  $("chat-error").textContent=reason?String(reason.message??reason):"";
  $("chat-error").hidden=!reason;
};
const invoke=(name,params)=>window.__TAURI__.core.invoke(name,params);

// One request to the daemon. "offline" means that nobody answered, any other error is a no.
const request=body=>invoke("session",{body});

// What the last `session` frame and the events after it said. The daemon owns all of it.
let run=null,workspace=null,route={},online=false,empty=true,phase="",toolStatus="",oldest=0,frame=0;
let models=[],trouble=null,refused=null,viewing=null,turn=null;
// The message the daemon has not answered yet, one it never answered, and what belongs to messages it took.
let sending=null, doubt=null, reviewing=false, composingDraft=false;
const outgoing=new Map();
let recall,historyPanel,handoffs,queue,attachments,keys,signIn;
// How many commands of the user run and can still be stopped.
let commands=0;
// Stop waits for a compaction to finish. A second Stop ends the turn at once.
let stopLater=false;
// The app gave up on the daemon, which it says in the trouble. The next message tries again first.
const over=()=>!online&&!!trouble&&!trouble.offer?.length;
let resubmit=false;
function receipt(value){
  $("receipt").textContent=value;
  $("receipt").hidden=!value;
}
const tidying="Compacting the context between turns, so your next message does not wait.";
async function local(area,body){
  if(!workspace)throw new Error("Choose a workspace first.");
  const scope=workspace, session=run;
  const response=await invoke("local_data",{workspace:scope,area,body});
  if(scope!==workspace||session!==run)throw new Error("Workspace changed.");
  return response;
}
// Only the first character of what the user typed counts. An answer to an agent is a quote with a reply.
const shell=()=>message.value.startsWith("!")&&!$("question").hasAttribute("data-context");
const hints={plain:"",command:""};
// The field shows that Enter runs a command, before anyone presses it.
function showMode(){
  const mode=shell()?"command":"plain", line=message.value.slice(1).trim();
  const hint=mode==="plain"?"":line?"Enter runs this on your computer, in "+(workspace?.split("/").at(-1)||"the workspace")+". The Orchestrator gets the output.":
    "Type a shell command after the !";
  $("composer").dataset.mode=mode;
  message.setAttribute("aria-description",hints[mode]);
  if($("shell-hint").textContent!==hint)$("shell-hint").textContent=hint;
}
function canSend(){
  return (online||over())&&!signIn.needed()&&!sending&&!reviewing&&!composingDraft&&!attachments?.busy()&&!!model.value&&
    (!!message.value.trim()||!!attachments?.values().length);
}
function updateCompose(){
  $("composer").setAttribute("aria-busy",String(!!phase));
  $("composer").dataset.ready=String(canSend());
  showMode();
}
const prompts=createApprovals({
  mount:box,thread:$("messages"),error,changed:render,
  send:(entry,{type,...answer})=>{
    if(phase==="stop")throw new Error("This approval is no longer active.");
    return request({op:"answer",allow:true,...answer});
  }
});
const timeline=new Timeline({
  formatError(){
    void invoke("render_failed",{driver:driver.value}).catch(()=>{});
    error("Showing plain text because formatting failed.");
  },
  restore(value){
    if(sending||composingDraft)return;
    message.setRangeText(value,message.selectionStart,message.selectionEnd,"end");
    message.oninput();message.focus();
  },
  stop:id=>stopCommand(id),
  cause:(line,cause)=>document.dispatchEvent(new CustomEvent("fern-cause",{detail:{line,cause}})),
  async older(){
    const from=frame;
    try{
      const {rows,more}=await request({op:"page",before:oldest});
      if(from!==frame)return;
      oldest=rows[0]?.seq??oldest;
      timeline.prepend(rows,more&&!!rows.length);
    }catch{timeline.asked=false;/* The next scroll asks again. */}
  }
});
const driver=$("chat-driver");
const harnesses={codex:"Codex",claude:"Claude Code",agy:"Antigravity"};
const driverName=()=>harnesses[driver.value]||"Fern";
const current=()=>models.find(m=>m.id===model.value);
function options(preferred,level){
  const rows=models.filter(m=>empty||m.harness===driver.value);
  setOptions(model,rows.map(m=>({id:m.id,name:m.name+"  ·  "+harnesses[m.harness],hint:m.defaultEffort+" default"})),preferred);
  if(!rows.some(m=>m.id===preferred))model.value="";
  else driver.value=current().harness;
  efforts(models,model.value,"effort",level);
}
function applyRoute({driver:client,model,effort,workspace:folder}){
  const moved=folder!==workspace;
  route={driver:client,model,effort,workspace:folder};
  workspace=folder;
  // The controls keep a choice that is still on its way.
  if(!changes)showRoute();
  if(!moved)return;
  historyPanel.reset();recall.reset();inventory(null);
}
function showRoute(){
  driver.value=route.driver;
  options(route.model,route.effort);
}
// One change at a time, because two requests can overtake each other. Only the last choice counts, and
// the "route" event says what the daemon made of it.
let choice=null, changes=null;
function changeRoute(body){
  choice={...choice,...body};
  return changes??=(async()=>{
    let known;
    while(choice){
      const body=choice, before=route;
      choice=null;
      try{await request({op:"route",...body});known=route!==before;error(null);}
      catch(reason){known=true;error(reason);}
    }
    changes=null;
    if(known)showRoute();
    render();
  })();
}
function render(){
  const busy=!!phase, start=!!run&&empty;
  const before=$("chat").classList.contains("empty");
  const rect=before && !start ? $("composer").getBoundingClientRect() : null;
  $("subject").textContent=workspace?.split("/").at(-1)||"";
  $("subject").title=workspace||"";
  message.readOnly=!!sending;
  $("driver-state").textContent=driver.value==="agy"?"Approvals in the interactive client":toolStatus;
  $("scope-hint").textContent=start?"":"Folder and client are fixed for this session. /restart unlocks both.";
  $("replace").textContent="Restart "+driverName();
  $("chat").toggleAttribute("data-commands",!!commands);
  timeline.state(online?phase:"",prompts.size>0,driverName(),stopLater);
  updateCompose();
  for(const id of ["model","effort"])$(id).disabled=busy||!online||!!queue?.size||!!handoffs?.size;
  $("launch").inert=busy;
  $("launch").hidden=busy;
  $("busy-client").hidden=!busy;
  $("welcome").hidden=!start;
  $("welcome-title").textContent=signIn.needed()?"Sign in to start":"What are we working on?";
  $("composer").hidden=signIn.needed();
  $("chat").classList.toggle("empty",start);
  $("end-grants").disabled=busy||!online;
  $("folder").disabled=!start||!online;
  $("folder").lastElementChild.textContent=workspace || "Choose a workspace";
  $("folder").title=workspace||"Choose a workspace";
  document.dispatchEvent(new CustomEvent("fern-lead",{detail:busy?"working":"idle"}));
  sync();timeline.scroll();
  if(rect && !matchMedia("(prefers-reduced-motion: reduce)").matches){
    const delta=rect.top-$("composer").getBoundingClientRect().top;
    $("composer").animate([{transform:"translateY("+delta+"px)"},{transform:"none"}],
      {duration:255,easing:"cubic-bezier(.2,.75,.25,1)"});
  }
}
// Why the session cannot go on or cannot start over, with what helps.
function blocked(){
  const row=$("blocked"), held=refused||trouble;
  row.hidden=!held;
  row.replaceChildren();
  if(!held)return;
  const offer=(label,click)=>{
    const button=text("button",label);
    button.type="button";button.onclick=click;
    row.append(button);
    return button;
  };
  row.append(text("span",held.message));
  for(const {id,title,state} of held.agents??[])
    offer(title,()=>document.dispatchEvent(new CustomEvent("fern-show",{detail:id}))).append(text("small",states[state]??state));
  if(held!==trouble)return;
  if(!held.offer?.length)offer("Try again",connect);
  for(const op of held.offer??[])offer(op==="replace"?"Restart "+driverName():"Run /restart",op==="replace"?replace:restart);
}
const states={working:"working",waiting:"waiting for an answer",queued:"queued"};
// The MCP servers that the running client reported. A new process reports its own.
let servers=null;
function inventory(next){
  servers=next;
  if(next)observeConnections(next);
  else observeConnections();
}
function setTrouble(next){trouble=next;if(next)resubmit=false;blocked();}
function refuse(next){refused=next;blocked();}
async function restart(){
  refuse(null);
  // The new session takes the draft over.
  await saveDraft();
  try{await request({op:"restart"});}
  catch(reason){refuse(reason);}
}
// The same thread in a new process. The agents belong to the daemon and keep working.
async function replace(){
  const held=servers;
  phase="replace";error(null);inventory(null);render();
  let refusal;
  try{await request({op:"replace"});}
  catch(reason){error(refusal=reason);if(!servers)inventory(held);}
  // A running turn still has to end. Without one, this was all.
  if(phase==="replace"&&(refusal||!timeline.turn)){phase=timeline.turn?"turn":"";render();}
}
function view(request){
  document.dispatchEvent(new CustomEvent("fern-view",{detail:{...request,run}}))
}
document.addEventListener("fern-viewing",({detail})=>{
  viewing=detail;
  if(online)request({op:"viewing",agent:viewing}).catch(()=>{});
});
document.addEventListener("fern-link",({detail:{href}})=>{
  if(!/^https:\/\//i.test(href)){
    const file=viewerLink(href)
    if(file)view(file)
    return
  }
  const session=run;
  const open=()=>invoke("open_reference",{href}).catch(reason=>{
    if(session===run)error(reason);
  });
  const dialog=$("reference");
  dialog.querySelector("p").textContent=new URL(href).href;
  dialog.returnValue="";
  dialog.onclose=()=>{if(dialog.returnValue==="open" && session===run)void open();};
  dialog.showModal();
});
const nativeSizing=CSS.supports("field-sizing","content");
function autosize(){
  if(nativeSizing)return;
  message.style.height="auto";
  if(message.value)message.style.height=message.scrollHeight+"px";
}
if(!nativeSizing){
  let width=0;
  new ResizeObserver(([entry])=>{
    if(width===entry.contentRect.width)return;
    width=entry.contentRect.width;
    autosize();
  }).observe($("composer"));
}
// The daemon keeps the text in the composer, so a closed window loses nothing.
// Two writes can arrive in either order, so each has a number and only the last answer counts.
let saved="", saving=null, drafts=0;
async function saveDraft(){
  clearTimeout(saving);saving=null;
  const text=message.value;
  if(text===saved||!online)return;
  const number=++drafts;
  saved=null;
  try{
    await request({op:"draft",text,number});
    if(number===drafts)saved=text;
  }catch{/* The next change or connection saves it. */}
}
function write(value){
  message.value=value;autosize();updateCompose();
}
// Everything on the page comes from here and from the events that follow.
function open(m){
  const first=!run, other=run!==m.run;
  frame++;
  if(other){outgoing.clear();sending=doubt=null;}
  run=m.run;online=true;turn=null;oldest=m.rows[0]?.seq??0;
  empty=m.empty;
  phase=toolStatus="";stopLater=false;commands=0;
  setTrouble(null);refuse(null);error(null);receipt("");
  prompts.clear();handoffs.reset();queue.clear(!other);grants([]);inventory(null);
  applyRoute(m);
  if(!model.value)error("The session’s model is no longer in the catalog. Select another one in Settings.");
  follow(run);
  render();
  keys.clear();
  timeline.open(m.rows,m.more);
  for(const row of m.rows){
    if(row.type==="command")keys.remember("!"+row.command);
    else if((row.type==="said"||row.from==="user")&&row.from!=="command"&&row.text)keys.remember(row.text);
  }
  if(timeline.turn){
    phase="turn";
    turn=m.rows.findLast(row=>row.type==="turn");
  }
  if(empty)receipt(m.rows.filter(row=>row.type==="note").map(row=>row.text).join(" "));
  else if(first)elsewhere();
  // Text in the window is newer than what the daemon has.
  drafts++;saved=m.draft;
  if(first&&!message.value)write(m.draft);
  else void saveDraft();
  if(viewing)request({op:"viewing",agent:viewing}).catch(()=>{});
  if(first)void adoptRoute(saved=>empty&&models.some(m=>m.id===saved.model)&&changeRoute(saved));
  render();
  if(other)message.focus();
  const again=resubmit&&!other;
  resubmit=false;
  if(sending)void deliver();
  else if(again)$("composer").requestSubmit();
}
function grants(items){
  $("grants").replaceChildren(...items.length?items.map(item=>{
    const line=text("div",item.text);
    line.append(text("small",item.scope));
    return line;
  }):[text("p","No session grants.")]);
}
// A message left the composer for good, as its own turn or inside the running one.
function delivered(id){
  const sent=outgoing.get(id);
  if(!sent)return;
  recall.delivered(sent.picked);sent.picked=null;
  sent.settled?.("sent");
}
function receive(m){
  if(m.type==="session")return open(m);
  // The daemon shows the message, so it has it, whatever became of the answer.
  if(["turn","said","waiting","command"].includes(m.type))for(const {id} of m.items??[m])
    for(const sent of [sending,doubt])if(sent?.body.id===id)accepted(sent);
  switch(m.type){
    case "offline":
      online=false;receipt("Lost the connection to the daemon. Reconnecting…");
      break;
    case "engine_wait":
      receipt("Fern was updated. The previous daemon still runs agents, so this window connects when they finish.");
      break;
    case "trouble":
      // Without a connection it is the reason why the app no longer tries.
      if(!online)receipt("");
      setTrouble(m.message?m:null);break;
    case "turn":
      turn=m;phase="turn";stopLater=false;error(null);receipt("");
      // From the first message on, only models of this client can be picked.
      if(empty){empty=false;options(route.model,route.effort);}
      timeline.draw(m);
      if(m.from==="user"){keys.remember(m.text);delivered(m.id);}
      break;
    case "said":
      timeline.draw(m);
      if(m.from!=="command")keys.remember(m.text);
      delivered(m.id);outgoing.delete(m.id);return;
    case "command":
      if(empty){empty=false;options(route.model,route.effort);receipt("");}
      // A page that is not loaded brings the row with it.
      if(m.seq<oldest)return;
      timeline.draw(m);
      if(m.status==="running")keys.remember("!"+m.command);
      break;
    case "commands":commands=m.running;break;
    case "output":timeline.draw(m);return;
    case "item":case "delta":case "plan":case "usage":case "progress":case "quiet":
      timeline.draw(m);return;
    case "note":
      // An empty session shows no rows. What /restart cleaned up comes here.
      if(empty)receipt(m.text);
      timeline.draw(m);return;
    case "done":{
      timeline.draw(m);
      phase="";stopLater=false;
      const sent=outgoing.get(turn?.id);
      // The client never took it, so it is still the user's to send.
      if(m.accepted===false&&turn?.from==="user"){
        sent?.settled?.("removed");
        if(!message.value&&!sending&&!composingDraft&&!attachments.values().length&&!attachments.busy()){
          write(turn.text);void saveDraft();
          if(sent?.images)attachments.restore(sent.images);
        }
      }
      outgoing.delete(turn?.id);turn=null;
      break;
    }
    case "waiting":queue.show(m);break;
    case "route":applyRoute(m);break;
    case "grants":grants(m.items);return;
    case "learned":receipt("Saved a correction locally. Review it in Personalization.");return;
    case "handoff":handoffs.receive(m);break;
    case "tools":
      if(m.servers){inventory(m.servers);handoffs.observe(m.servers);}
      if(driver.value==="codex")toolStatus=m.computer?"Computer use available":"Computer use not reported";
      break;
    case "questions": case "approval":prompts.add(m);break;
    case "resolved":prompts.remove(m.request);break;
    case "stopping":stopLater=phase==="stop";break;
    case "compaction":
      if(m.state==="started"&&!phase)receipt(tidying);
      else if($("receipt").textContent===tidying)receipt("");
      break;
    case "notice":
      error(m.message);
      if(m.stopping===false&&timeline.turn){phase="turn";stopLater=false;}
      break;
    case "view_request":
      if(!m.replay && m.request)view({...m.request,from:"lead"})
      return
    default:return;
  }
  render();
}
// Typing or, before that, signing in.
const focus=()=>signIn.needed()?signIn.focus():message.focus();
// The same id twice is one message, so a send without an answer is repeated after the next frame.
async function deliver(){
  const current=sending, {body}=current, connection=frame;
  render();
  // It runs on the model that was chosen before it.
  await changes;
  try{await request(body);}
  catch(reason){
    if(reason?.code==="offline"){
      // The stream ends as well if the daemon is gone. If it holds, no frame comes that could help.
      await new Promise(resolve=>setTimeout(resolve,1000));
      if(!online||connection!==frame)return;
    }
    if(current!==sending)return;
    sending=null;
    if(reason?.code==="offline")doubt=current;
    else outgoing.delete(body.id);
    // The text stays for after the sign-in, whose button says enough.
    if(reason?.code==="signed_out")await signIn.check();
    error(signIn.needed()?null:reason);render();
    return;
  }
  if(current===sending)accepted(current);
}
function accepted(current){
  const {body,draft,answer}=current;
  if(current===doubt)error(null);
  sending=doubt=null;
  answer.accept?.();
  if(body.op==="send")recall.clear();
  if(message.value===draft){
    write("");
    if(body.images)attachments.clear();
  }
  void saveDraft();
  render();
}
async function stop(){
  if(phase!=="turn"&&!stopLater)return;
  phase="stop";stopLater=false;render();
  message.focus();
  try{await request({op:"stop"});}
  catch(reason){
    if(phase==="stop")phase=timeline.turn?"turn":"";
    // The turn ended first, which is what Stop wanted.
    if(reason?.code!=="gone")error(reason);
    render();
  }
}
async function stopCommand(id){
  try{await request({op:"stop_command",id});}
  catch(reason){if(reason?.code!=="gone")error(reason);}
}
async function choose(){
  if(run&&!empty)return;
  try{
    const selected=await invoke("choose_workspace");
    if(selected)await changeRoute({workspace:selected});
    else if(!workspace && $("chat-error").hidden)
      error("Choose a folder to start. You can also run fern desktop from your project.");
    message.focus();
  }
  catch(reason){error(reason);}
}
// The folder of the last launch, which only an empty session takes.
let asked=null;
function elsewhere(){
  if(asked&&asked!==workspace)
    receipt("This session runs in "+workspace+". Run /restart to change the folder.");
}
function launched(folder){
  asked=folder;
  if(over())return void connect();
  if(!run)return;
  if(empty&&folder&&folder!==workspace)void changeRoute({workspace:folder});
  else elsewhere();
}
async function connect(){
  setTrouble(null);
  if(!online)setTimeout(()=>{if(!online&&!trouble&&$("receipt").hidden)receipt("Connecting to the daemon…");},400);
  try{
    await adopt(request);
    await invoke("session_open");
  }catch(reason){
    receipt("");setTrouble({message:String(reason?.message??reason),offer:[]});
  }
}
async function start(){
  const info=await invoke("chat_info");
  document.addEventListener("keydown",event=>{
    if(event.defaultPrevented||composing(event)||document.querySelector("dialog[open],.picker-list")||!$("terminal").hidden)return;
    // A held key must not stop the turn that follows. Commands stop first, also while a decision is open.
    if(event.key==="Escape" && commands){
      event.preventDefault();
      if(!event.repeat)void stopCommand();
    }else if(event.key==="Escape" && !prompts.size && (phase==="turn"||stopLater)){
      event.preventDefault();
      if(!event.repeat)void stop();
    }
    if(event.key==="," && (event.metaKey||event.ctrlKey)){event.preventDefault();$("settings").click();}
    if(event.ctrlKey && event.key==="o"){event.preventDefault();timeline.expand();}
  });
  asked=info.workspace;
  signIn=initSignIn(()=>{render();focus();});
  // The picker combines all harnesses. Put Opus first for Claude.
  models=info.models.sort((a,b)=>Number(b.id==="claude-opus-5-6")-Number(a.id==="claude-opus-5-6"));
  initTheme($("appearance"));
  historyPanel=initHistory(body=>local("ledger",body));
  recall=initRecall({mount:$("recall"),transcript:$("messages"),stats:$("memory-impact"),
    request:body=>local("memory",body),recipient:()=>driverName()+" · "+current()?.name});
  const memory=initMemory($("learning"),async body=>{
    const result=await local("memory",body);
    if(!["list","recall"].includes(body.op)){
      recall.clear();
      if((body.op==="reset"&&body.scope!=="corrections")||body.op==="forget"){
        for(const node of document.querySelectorAll(".note-receipt"))node.remove();
        recall.reset();
      }
      void recall.summary();
    }
    return result;
  },()=>invoke("open_notes"));
  $("settings").addEventListener("click",()=>{
    if($("learning-panel").open){void memory.refresh();void recall.summary();}
  });
  $("preferences").addEventListener("close",()=>{if(workspace)recall.draft(message.value);});
  $("learning-panel").ontoggle=()=>{if($("learning-panel").open){void memory.refresh();void recall.summary();}};
  initConnections($("connections"),async harness=>{
    if(!workspace)return {state:"workspace"};
    const original=workspace;
    const list=await invoke("discover_connections",{workspace,harness});
    if(original!==workspace)throw new Error("Workspace changed.");
    handoffs.observe(list);
    return list;
  });
  const handoff=body=>request({op:"handoff",...body}), results=new Map();
  handoffs=createHandoffs({
    mount:$("handoffs"),error,text:info.handoff,
    answer:({request,client})=>handoff({request,client,action:client?"approve":"decline"}),
    stop:({request})=>handoff({request,action:"stop"}),
    deliver:(report,{request:number,id=crypto.randomUUID()})=>{
      // Keep the result local until the user chooses to share this particular reply. The daemon keeps it
      // until then as well, and takes the message with its id as the answer.
      const original=run, panel=text("details","","handoff-result");
      const review=text("summary","Handoff result · Review before sharing");
      const share=text("button","Send update to "+driverName());
      share.type="button";
      share.onclick=async()=>{
        if(run!==original||share.disabled)return;
        share.disabled=true;
        try{await request({op:"send",id,text:report});share.textContent="Added to this conversation";dismiss.remove();}
        catch(reason){share.disabled=false;error(reason);}
      };
      const setup=text("button","Set up access for "+driverName());
      setup.type="button";setup.onclick=()=>{$("settings").click();$("connections-panel").open=true;};
      const dismiss=text("button","Dismiss");
      dismiss.type="button";
      dismiss.onclick=async()=>{
        try{await handoff({request:number,action:"dismiss"});panel.remove();message.focus();}
        catch(reason){error(reason);}
      };
      panel.append(review,text("pre",report),share,setup,dismiss);panel.open=true;
      // A no that seemed lost can still get its answer.
      results.get(number)?.remove();
      results.set(number,panel);
      $("messages").append(panel);
      return true;
    },
    changed:render
  });
  attachments=initImages($("attachments"),$("chat"),message,updateCompose);
  queue=createFollowups({mount:$("outbox"),request,error,
    removed:id=>{outgoing.get(id)?.settled?.("removed");outgoing.delete(id);},
    unsaved:text=>{write([message.value,text].filter(Boolean).join("\n\n"));void saveDraft();}});
  model.onchange=()=>{
    if(driver.value!==current().harness)toolStatus="";
    driver.value=current().harness;
    efforts(models,model.value,"effort",current().defaultEffort);
    recall.clear();
    return effort.onchange();
  };
  effort.onchange=()=>changeRoute({model:model.value,effort:effort.value});
  keys=promptKeys(message,{
    attach:["Attach an image",()=>attachments.browse()],
    settings:["Open Settings",()=>$("settings").click()],
    model:["Model and settings",()=>$("settings").click()],
    restart:["Start a new session with an empty context",restart,true],
    tools:["Interactive clients and tools",()=>{$("settings").click();$("advanced").open=true;}],
    transcript:["Expand or collapse tool calls",()=>timeline.expand()]
  },()=>online);
  $("diagnostics").onclick=async()=>{
    const list=$("error-list");
    list.replaceChildren();
    $("errors").showModal();
    try{
      const data=await invoke("recent_failures");
      if(!data.length)list.append(text("p","No desktop failures recorded."));
      for(const row of data){
        const line=text("div",row.harness+" · "+row.stage+" · "+row.code.replaceAll("_"," "));
        line.append(text("small",new Date(row.at).toLocaleString()+" · "+row.count+" occurrence"+(row.count===1?"":"s")));
        list.append(line);
      }
    }catch{list.append(text("p","Could not load the local history."));}
  };
  await window.__TAURI__.event.listen("launched-again",({payload})=>launched(payload));
  await window.__TAURI__.event.listen("session-event",({payload})=>receive(payload));
  await setupConsole({driverName,workspace:()=>workspace,error,returned:()=>{render();focus();void signIn.check();}});
  $("escape").onclick=stop;
  $("replace").onclick=replace;
  $("end-grants").onclick=()=>{
    $("preferences").close();
    void replace();
  };
  $("folder").onclick=choose;
  message.addEventListener("compositionstart",()=>{composingDraft=true;updateCompose();});
  message.addEventListener("compositionend",()=>{
    composingDraft=false;updateCompose();
  });
  message.oninput=()=>{
    autosize();keys.input();updateCompose();
    if(refused)refuse(null);
    saving??=setTimeout(saveDraft,300);
    if(workspace)recall.draft(shell()?"":message.value);
  };
  document.addEventListener("fern-context",showMode);
  document.addEventListener("visibilitychange",()=>{if(document.hidden)void saveDraft();});
  addEventListener("pagehide",saveDraft);
  const mac=/Mac/.test(navigator.platform);
  hints.plain="Enter to send or steer. "+(mac?"Command":"Control")+
    " Enter to interrupt and send. Shift Enter for a new line. Escape stops a response. Drop or paste images.";
  hints.command="Enter to run this command. Shift Enter for a new line. Escape stops a running command.";
  showMode();
  message.onkeydown=e=>{
    if(message.readOnly||composing(e)||keys.keydown(e))return;
    if(e.key==="Enter"&&!e.shiftKey){
      e.preventDefault();
      if(e.repeat)return;
      if(phase==="turn"&&(mac?e.metaKey:e.ctrlKey))void submit(true);
      else $("composer").requestSubmit();
    }
  };
  function supportedImages(){
    if(!attachments.values().length||driver.value!=="agy")return true;
    error("Image input is unavailable for this Antigravity client.");return false;
  }
  $("composer").onsubmit=e=>{e.preventDefault();return submit(false);};
  function quoted(text){
    const detail={text}
    document.dispatchEvent(new CustomEvent("fern-quote",{detail}))
    return detail
  }
  async function submit(now){
    if(shell())return runCommand();
    if(!canSend()||keys.select()||!supportedImages())return;
    if(!online){resubmit=true;return connect();}
    if(now&&handoffs.size){error("Finish the handoff before sending.");return;}
    if(!workspace)await choose();
    if(!workspace||!canSend())return;
    const draft=message.value, images=attachments.values(), session=run;
    reviewing=true;updateCompose();
    let picked;
    try{
      picked=await recall.prepare(draft);
      if(session!==run||!online||composingDraft||draft!==message.value||attachments.busy()||
        JSON.stringify(images)!==JSON.stringify(attachments.values()))return;
    }catch(reason){error(reason);return;}
    finally{reviewing=false;updateCompose();}
    const answer=quoted(draft), body={op:"send",id:crypto.randomUUID(),text:answer.text};
    if(images.length)body.images=images;
    if(picked?.selected.length)body.wire=answer.text+picked.wire.slice(draft.length);
    // The user has seen the notes that fit, so the daemon adds none.
    if(picked)body.offered=true;
    // Sent again as it was, a message without an answer keeps its id.
    const same=({op,text,wire,images})=>JSON.stringify([op,text,wire,images]);
    if(doubt&&same(doubt.body)===same(body))body.id=doubt.body.id;
    if(now)body.now=true;
    outgoing.set(body.id,{picked,settled:answer.settled,images:body.images});
    sending={body,draft,answer};
    error(null);keys.hide();timeline.sticky=true;
    await deliver();
  }
  // Images and saved notes are for messages, so they stay.
  async function runCommand(){
    if(!canSend()||!message.value.slice(1).trim())return;
    if(!online){resubmit=true;return connect();}
    if(!workspace)await choose();
    if(!workspace||!canSend())return;
    const draft=message.value, body={op:"command",id:crypto.randomUUID(),text:draft};
    if(doubt?.body.op==="command"&&doubt.body.text===draft)body.id=doubt.body.id;
    sending={body,draft,answer:{}};
    error(null);keys.hide();timeline.sticky=true;
    await deliver();
  }
  if(info.problem)error(info.problem);
  await signIn.check();
  render();focus();
  await connect();
}
start().catch(error);
