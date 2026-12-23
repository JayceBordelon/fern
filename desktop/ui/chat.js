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
import {defaultFor,claudeDefault} from "./routes.js"
import {viewerLink} from "./markdown.js"
import {chatButtons,setupConsole,efforts,setOptions,sync,follow} from "./console.js"

const $=id=>document.getElementById(id);
const text=(tag,value,cls)=>{
  const node=document.createElement(tag);
  node.textContent=value??"";
  if(cls)node.className=cls;
  return node;
};
const box=$("prompt-box"), message=$("message"), model=$("model"), effort=$("effort");
const error=reason=>{
  $("chat-error").textContent=reason?String(reason):"";
  $("chat-error").hidden=!reason;
};
const invoke=(name,params)=>window.__TAURI__.core.invoke(name,params);

let key=0,workspace=null,thread=null,run=null,ready=false,phase="",pending=null,title="New chat",models=[];
let recents=[],toolStatus="",queued=0,fromQueue=false,workspaceId=null;
// Only the latest user follow-up has a receipt that a Codex echo can update.
let receiptId=null;
function bindQueue(){
  queue.bind({key,run,thread,scope:JSON.stringify([workspaceId,driver.value,model.value,effort.value])});
}
function routeChanged(){
  if(!ready)return;
  if(!phase&&driver.value==="claude")void action({type:"stop"}).catch(error);
  bindQueue();
}
function unconfirmed(){
  clearTimeout(steering?.timer);
  steering?.resolve(null);
  steering=null;
}
function receipt(value,id=null){
  receiptId=id;
  $("receipt").textContent=value;
  $("receipt").hidden=!value;
}
let recall,selection=null,reviewing=false;
let historyPanel, memory, handoffs, queue, attachments, activeTurn="", inFlightImages=[], steering=null;
let early=0, sendAfterStop=null, submission=null, recovered=null, composingDraft=false;
// Stop waits for a compaction to finish. A second Stop ends the turn at once.
let stopLater=false;
const tidying="Compacting this long chat now, so your next message does not wait.";
async function local(area,body){
  if(!workspace)throw new Error("Choose a workspace first.");
  const scope=workspace, currentKey=key;
  const response=await invoke("local_data",{workspace:scope,area,body});
  if(scope!==workspace||currentKey!==key)throw new Error("Workspace changed.");
  return response;
}
function canSend(){
  return !reviewing&&!composingDraft&&!attachments?.busy()&&!!model.value&&!sendAfterStop&&phase!=="opening"&&
    (pending===null||fromQueue||submission?.shown)&&(!!message.value.trim()||!!attachments?.values().length);
}
function updateCompose(){
  $("composer").setAttribute("aria-busy",String(!!phase));
  $("composer").dataset.ready=String(canSend());
}
const canSteer=()=>phase==="turn"&&driver.value!=="agy"&&!!activeTurn&&!steering;
function busyState(){
  queue?.state({busy:!!phase,approval:reviewing||prompts.size>0||!!handoffs?.size,connected:ready,
    canSteer:canSteer()});
}
const prompts=createApprovals({
  mount:box,thread:$("messages"),grants:$("grants"),error,changed:render,
  send:(entry,value)=>{
    if(entry.key!==key || phase==="stop")throw new Error("This approval is no longer active.");
    return action(value);
  }
});
const timeline=new Timeline({
  formatError(){
    void invoke("render_failed",{driver:driver.value}).catch(()=>{});
    error("Showing plain text because formatting failed.");
  },
  restore(value){
    if(pending!==null||sendAfterStop||composingDraft)return;
    if(recovered?.prompt===value)recovered=null;
    message.setRangeText(value,message.selectionStart,message.selectionEnd,"end");
    message.oninput();message.focus();
  }
});
const {items}=timeline;
let keys;
const driver=$("chat-driver");
const harnesses={codex:"Codex",claude:"Claude Code",agy:"Antigravity"};
const driverName=()=>harnesses[driver.value]||"Fern";
const current=()=>models.find(m=>m.id===model.value);
const effortName=()=>effort.selectedOptions[0]?.text||"";
const routeKey="fern.defaultRoute.v1";
let defaultRoute=null, needsRoute=false, source="user", submittedDraft, submittedAnswer
function useDefault(){
  needsRoute=!defaultRoute;
  options(defaultRoute?.model||claudeDefault,defaultRoute?.effort)
}
function saveRoute(){
  if(thread||run||!current())return;
  needsRoute=false;
  defaultRoute={model:model.value,effort:effort.value,revised:true}
  try{localStorage.setItem(routeKey,JSON.stringify(defaultRoute));}
  catch{error("This default will last until Fern closes.");}
}
function askRoute(resuming=false){
  const dialog=$("preferences");
  const original=message.value,session=key;
  dialog.dataset.routing="true";
  $("route-question").hidden=false;
  $("route-question").textContent=resuming
    ?"The previous model or effort is unavailable. Choose how to resume this chat."
    :"Choose a default for new chats. You can change it in Settings.";
  $("prefs-title").textContent="Which model should Fern use?";
  $("settings-done").textContent=resuming?"Resume":"Save and send";
  $("settings").click();
  dialog.addEventListener("close",()=>{
    delete dialog.dataset.routing;
    $("route-question").hidden=true;
    $("prefs-title").textContent="Settings";
    $("settings-done").textContent="Done";
    if(key!==session)return;
    if(dialog.returnValue!=="send"){
      if(resuming)reset();else useDefault();
      render();
      return;
    }
    if(resuming){void openChat();return;}
    saveRoute();
    if(original===message.value)$("composer").requestSubmit();
  },{once:true});
  dialog.returnValue="";
}
function options(preferred,level){
  const rows=models.filter(m=>!(thread||run)||m.harness===driver.value);
  setOptions(model,rows.map(m=>({id:m.id,name:m.name+"  ·  "+harnesses[m.harness],hint:m.defaultEffort+" default"})),preferred);
  driver.value=current()?.harness||"codex";
  efforts(models,model.value,"effort",level);
}
const historyKey="fern.threads.v1";
function remember(){
  if(!thread || (title==="New chat" && !items.size))return;
  recents=[{thread,run,workspace,title,driver:driver.value,model:model.value,effort:effort.value},...recents.filter(row=>row.thread!==thread)].slice(0,32);
  try {localStorage.setItem(historyKey,JSON.stringify(recents.map(row=>({...row,title:"Saved chat"}))));} catch { /* History is optional. */ }
}
function render(){
  const busy=!!phase;
  const before=$("chat").classList.contains("empty");
  const rect=before && busy ? $("composer").getBoundingClientRect() : null;
  $("subject").textContent=title;
  const pinned=!!run||!!thread;
  message.readOnly=!!sendAfterStop||pending!==null&&!fromQueue&&!submission?.shown;
  const hint=driver.value==="agy"?"Approvals in the interactive client":toolStatus;
  $("driver-state").textContent=hint;
  $("scope-hint").textContent=pinned?"This conversation stays with "+driverName()+".":"The model and effort you choose here become your default for new chats.";
  timeline.state(phase,prompts.size>0,driverName(),stopLater);
  updateCompose();
  $("reconnect").hidden=busy||ready||!thread;
  chatButtons(busy || !$("terminal").hidden)
  for(const id of ["model","effort"])$(id).disabled=busy
  $("launch").inert=busy;
  $("launch").hidden=busy;
  $("busy-client").hidden=!busy;
  if(queued||handoffs?.size)for(const id of ["model","effort"])$(id).disabled=true;
  const empty=!pinned&&!busy&&!items.size;
  $("welcome").hidden=!empty;
  $("chat").classList.toggle("empty",empty);
  $("end-grants").disabled=!ready;
  $("end-grants").textContent=busy?"Stop and end chat to clear session grants":"End chat and clear session grants";
  $("folder").disabled=busy||pinned;
  $("folder").lastElementChild.textContent=workspace || "Choose a workspace";
  $("folder").title=workspace||"Choose a workspace";
  sync();timeline.scroll();busyState();
  if(rect && !matchMedia("(prefers-reduced-motion: reduce)").matches){
    const delta=rect.top-$("composer").getBoundingClientRect().top;
    $("composer").animate([{transform:"translateY("+delta+"px)"},{transform:"none"}],
      {duration:255,easing:"cubic-bezier(.2,.75,.25,1)"});
  }
}
function hidePrompts(){prompts.clear();}
const action=value=>invoke("chat_action",{key,action:value});
function view(request){
  const detail={...request,key,run}
  document.dispatchEvent(new CustomEvent("fern-view",{detail}))
}
document.addEventListener("fern-link",({detail:{href}})=>{
  if(!/^https:\/\//i.test(href)){
    const file=viewerLink(href)
    if(file)view(file)
    return
  }
  const session=key;
  const open=()=>invoke("open_reference",{key:session,href}).catch(reason=>{
    if(session===key)error(reason);
  });
  const dialog=$("reference");
  dialog.querySelector("p").textContent=new URL(href).href;
  dialog.returnValue="";
  dialog.onclose=()=>{if(dialog.returnValue==="open" && session===key)void open();};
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
// An absent token count says nothing about whether a client processed a message.
function canRetry(m){
  return submission?.empty&&!submission.used&&!submission.retried&&!m.accepted&&
    phase==="turn"&&!steering&&(m.type==="done"&&m.status==="failed"||
      m.type==="closed"&&thread||m.type==="error"&&m.retryable);
}
function retryEmpty(reason){
  submission.retried=true;submission.failure=reason;
  activeTurn="";hidePrompts();error(null);
  timeline.update({type:"progress",phase:"retrying"});
  receipt("No tokens used. Retrying once…");
  if(ready)void send(true);
  else{
    // End the old queue turn before disconnecting so reconnect keeps its waiting drafts live.
    queue.completed();
    void openChat();
  }
}
// A newer draft owns the editor, including its selection and any active IME composition.
// Restore the failed request by itself once the newer message has left.
function restoreFailed(){
  if(!recovered||message.value||pending!==null||sendAfterStop||reviewing||composingDraft||
    attachments.busy()||attachments.values().length)return;
  const {prompt,request}=recovered;
  recovered=null;
  message.value=prompt;
  if(request.images.length)attachments.restore(request.images);
  message.oninput();
}
function finish(status,reason){
  if(status==="failed"&&submission?.retried&&!submission.sent&&!submission.shown)
    timeline.begin(source==="worker"?"":submission.prompt||"Image",current()?.name||driverName(),effortName());
  timeline.finish(status,reason);
  if(submission?.retried){
    receipt("");
    if(status==="failed"&&submission.sent&&source==="user"){
      recovered=submission;
      restoreFailed();
    }
  }
  submission=null;
}
// A message shown during compaction has left the composer before Claude confirmed it.
const unsentEarly=()=>submission?.shown&&!submission.sent?submission:null;
function fail(reason){
  sendAfterStop=null;stopLater=false;
  queue?.failed("Check the conversation before sending again.");
  activeTurn="";unconfirmed();
  const unsent=unsentEarly();
  finish("failed",reason);phase="";
  if(pending && !fromQueue && !unsent && !message.value)message.value=pending;
  fromQueue=false;selection=null;
  pending=null;inFlightImages=[];
  if(unsent){recovered=unsent;restoreFailed();}
  hidePrompts();error(reason);autosize();render();
}
async function send(retry=false){
  if($("receipt").textContent===tidying)receipt("");
  if(!retry)submission={prompt:pending,draft:submittedDraft,request:{type:"send",text:selection?.wire??pending,
    images:inFlightImages,model:model.value,effort:effort.value}};
  const current=submission;
  phase="turn";timeline.sticky=true;render();
  try{
    await action(current.request);
  } catch(reason){if(current===submission)fail(reason);}
}
// Move the message from the composer to the conversation and open its turn.
function present(id,begin=true){
  // Workers' messages start the turn without speaking for the person. The live layer shows them.
  const worker=source==="worker", display=pending||"Image";
  if(!items.size&&!worker)title=pending.replace(/\s+/g," ").trim().slice(0,64)||"Image";
  if(!worker)timeline.put({id:"user-"+id,role:"user",text:display});
  if(begin)timeline.begin(worker?"":display,current()?.name||driverName(),effortName());
  if(pending&&!worker)keys.remember(pending);
  if(fromQueue)return;
  if(message.value===submission?.draft){
    message.value=""
    autosize()
  }
  if(inFlightImages.length)attachments.clear();
}
function receive(m){
  if(m.key!==key)return;
  const retry=canRetry(m);
  // The live layer tracks a working Orchestrator even when no message was sent.
  const detail=m.type==="background"?{...m,type:"sent",background:true}:retry?{...m,retrying:true}:m;
  document.dispatchEvent(new CustomEvent("fern-chat",{detail}));
  if(submission&&m.type==="usage")submission.empty=m.input===0&&m.output===0;
  // Never replay visible work or tool calls.
  if(submission && (m.type==="usage"&&(m.input>0||m.output>0) ||
    ["item","delta","approval","questions","handoff","included","plan","view_request"].includes(m.type) ||
    m.type==="steered"&&m.ok))submission.used=true;
  switch(m.type){
    case "view_request":
      if(!m.replay && m.request)view({...m.request,from:"lead"})
      return
    case "daemon_wait":
      receipt("Waiting for workers to finish before updating the Fern engine.");
      break;
    case "ready":{
      receipt("");
      ready=true;thread=m.thread;run=m.run;workspaceId=m.workspaceId;
      bindQueue();
      if(driver.value!=="codex")toolStatus="";
      follow(run);options(model.value,effort.value);
      if(submission?.retried){
        const {request,turn,failure}=submission;
        const echo=[request.text.trim()?request.text:"",...request.images.map(()=>"[Image]")].filter(Boolean).join("\n");
        if(m.items.some(item=>item.role==="user"&&(item.turn?item.turn===turn:item.text===echo))){
          fail((failure||"The orchestrator disconnected.")+" This request is already in the saved conversation.");
        }else void send(true);
        break;
      }
      // Only Codex returns the earlier messages. Keep the ones on screen for the others.
      const kept=!m.items.length&&items.size>0;
      if(!kept){timeline.clear();keys.clear();}
      for(const item of m.items){timeline.put(item);if(item.role==="user")keys.remember(item.text);}
      if(thread && !kept && driver.value!=="codex" && !m.items.length)
        $("messages").append(text("div","Continuing in "+driverName()+". Earlier messages are in the original client.","turn-end"));
      if(m.items.length)title=m.items.find(row=>row.role==="user")?.text.slice(0,64)||title;
      phase="";remember();
      if(pending!==null)void send();
      break;
    }
    case "session":thread=m.id;if(m.servers){observeConnections(m.servers);handoffs.observe(m.servers);}bindQueue();remember();break;
    case "steered":
      if(steering?.id===m.id&&steering.turn===m.turn){
        clearTimeout(steering.timer);
        if(m.ok){
          if(steering.origin!=="worker")timeline.put({id:"steer-"+m.id,role:"user",text:steering.text||"Image"});
          if(m.turn!==activeTurn)receipt("Follow-up delivered to the previous turn.");
          else if(steering.origin!=="worker")receipt(steering.included?"Applied to current turn input":"Delivered to current turn",m.id);
          steering.resolve(m.turn);
        }else{
          steering.reject();
          receipt("Follow-up queued for the next turn.");
        }
        steering=null;
      }
      break;
    case "included":
      if(m.turn===activeTurn){
        if(steering?.id===m.id)steering.included=true;
        if(receiptId===m.id)receipt("Applied to current turn input",m.id);
      }
      break;
    case "background":
      phase="turn";activeTurn=m.turn;busyState();
      // A draft already on stdin still needs its own echo.
      if(pending===null)queue.delivered(m.turn);
      timeline.begin("",current()?.name||driverName(),effortName()+" · after background work");
      break;
    case "sent":{
      const included=activeTurn===m.turn;
      if(m.steer&&steering?.id===m.steer){
        // Claude consumed this follow-up after its previous result. It opens a new turn.
        pending=steering.text;source=steering.origin;fromQueue=true;
        steering.resolve(m.turn);steering=null;phase="turn";
      }
      activeTurn=m.turn;
      if(submission){
        submission.sent=true;submission.turn=m.turn;
        if(driver.value==="claude")submission.used=true; // Sent only once Claude has the message.
      }
      queue.delivered(m.turn);
      if(pending!==null){
        receipt(fromQueue&&source!=="worker"?"Follow-up delivered":"");
        if(!submission?.shown)present(m.turn,!included);
        else if(!timeline.turn)timeline.begin(submission.prompt||"Image",current()?.name||driverName(),effortName());
        recall.delivered(selection);selection=null;
        if(!fromQueue)submittedAnswer?.("sent");
        const owner=key;
        if(source==="user"&&pending&&pending.length<=12000)void local("memory",{
          op:"feedback",kind:"correction",stage:"chat",session:run,text:pending
        }).then(result=>{
          if(result.recorded>0&&owner===key)receipt("Saved a correction locally. Review it in Personalization.");
        }).catch(()=>{});
        fromQueue=false;
        inFlightImages=[];pending=null;remember();restoreFailed();
      }
      // The turn to interrupt ended first. This one took its place.
      if(sendAfterStop)void interrupt();
      break;
    }
    case "progress":
      // Claude can compact a long chat or retry before it confirms the message, which can take
      // minutes. Show the message now and free the composer for a follow-up.
      if(["compacting","retrying"].includes(m.phase)&&pending!==null&&!fromQueue&&submission&&!activeTurn&&!submission.shown){
        submission.shown=true;present("early-"+(++early));render();
      }
      timeline.update(m);return;
    case "usage":case "plan":case "quiet":timeline.update(m);return;
    case "item":timeline.put(m.item);return;
    case "delta":timeline.put({id:m.id,text:m.text,role:"assistant"},true);return;
    case "handoff":handoffs.receive(m);break;
    case "tools":if(m.servers){observeConnections(m.servers);handoffs.observe(m.servers);}if(driver.value==="codex")toolStatus=m.computer?"Computer use available":"Computer use not reported";break;
    case "questions": case "approval":prompts.add(m);break;
    case "resolved":prompts.remove(m.request);break;
    case "stopping":
      stopLater=phase==="stop";
      break;
    case "compaction":
      if(m.state==="started"&&!phase)receipt(tidying);
      else if($("receipt").textContent===tidying)receipt("");
      break;
    case "interrupt_failed":
      phase="turn";sendAfterStop=null;stopLater=false;
      error(m.message);
      break;
    case "notice":
      error(m.message);
      if(m.approval && m.message){
        const review=text("button","Open client settings");
        review.type="button";
        review.onclick=()=>{
          $("settings").click();
          $("advanced").open=true;
          $("mode").value="resume";
          $("mode").dispatchEvent(new Event("change",{bubbles:true}));
          requestAnimationFrame(()=>{
            if(!$("preferences").open)return;
            const focus=phase?$("advanced").querySelector("summary"):document.querySelector("#mode + .picker")||$("mode");
            focus.focus({preventScroll:true});
            $("preferences").scrollTop=$("preferences").scrollHeight;
          });
        };
        $("chat-error").append(" ",review);
      }
      break;
    case "error":
      if(retry)return retryEmpty(m.message);
      fail(m.message);break;
    case "closed":
      if(phase==="opening"||$("receipt").textContent===tidying)receipt("");
      handoffs.reset();observeConnections();prompts.reset();ready=false;toolStatus="Disconnected";
      if(retry)return retryEmpty(m.message);
      queue.disconnect();
      fail(m.message);break;
    case "done":{
      if(m.continuing){
        activeTurn="";hidePrompts();
        if(pending!==null)timeline.finish(m.status,m.message);
        else finish(m.status,m.message);
        // Keep the queue and any interrupt pending until the outstanding echo and result.
        break;
      }
      if(retry)return retryEmpty(m.message);
      stopLater=false;
      if(m.status==="completed")queue.completed();
      else if(m.status!=="interrupted")queue.failed("Turn failed.");
      if(receiptId && !steering && $("receipt").textContent==="Applied to current turn input"){
        receipt(m.status==="interrupted"?"Follow-up included before the turn stopped.":"Follow-up included in this turn.");
      }
      activeTurn="";
      if(steering){
        receipt("The turn ended before steering was confirmed. Check the transcript.");
        if(driver.value==="claude"&&m.status!=="completed")unconfirmed();
        else{
          const attempt=steering;
          attempt.timer=setTimeout(()=>{if(steering===attempt){unconfirmed();render();}},15000);
        }
      }
      fromQueue=false;selection=null;
      if(message.value&&!queued&&!reviewing&&!sendAfterStop)recall.draft(message.value);
      hidePrompts();phase="";pending=null;inFlightImages=[];
      const unsent=unsentEarly();
      finish(m.status,m.message);
      if(unsent&&!sendAfterStop&&!message.value){recovered=unsent;restoreFailed();}
      if(sendAfterStop){
        const next=sendAfterStop;sendAfterStop=null;
        busyState();
        if(handoffs.size){error("Finish the handoff before sending.");break;}
        void sendDraft(next);return;
      }
      if(m.message || m.status==="failed")error(m.message||"Turn failed.");
      break;
    }
  }
  render();
}
async function sendDraft({original,images,chosen,draft,settled}){
  submittedDraft=draft;submittedAnswer=settled;
  pending=original;inFlightImages=images;selection=chosen;source="user";
  error(null);keys.hide();
  if(!ready)await openChat();else await send();
}
async function interrupt(){
  if(phase==="stop"){
    // The first Stop is waiting for a compaction. This one does not.
    if(!stopLater)return;
    stopLater=false;render();
    try{await action({type:"stop"});}catch(reason){fail(reason);}
    return;
  }
  queue?.pause();
  message.focus();
  if(phase==="opening"){
    receipt("");
    finish("interrupted");
    const old=key++;phase="";pending=null;selection=null;toolStatus="";render();
    await invoke("chat_close",{key:old}).catch(error);
  }else{
    phase="stop";render();
    try{await action({type:sendAfterStop?"interrupt":"stop"});}catch(reason){fail(reason);}
  }
}
async function openChat(){
  const token=++key;
  phase="opening";ready=false;toolStatus=driver.value==="codex"?"Checking tools":"";render();
  try{await invoke("chat_open",{options:{key,workspace,thread,run:thread?run:null,driver:driver.value,model:model.value}});}
  catch(reason){if(key===token){toolStatus="";fail(reason);}}
}
function reset(){
  const old=key++;
  sendAfterStop=null;submission=null;recovered=null;composingDraft=false;stopLater=false;
  queue?.bind(null);activeTurn="";unconfirmed();
  queued=0;fromQueue=false;inFlightImages=[];attachments?.clear();receipt("");
  historyPanel?.reset();handoffs?.reset();prompts.reset();observeConnections();recall?.reset();selection=null;
  void invoke("chat_close",{key:old}).catch(error);
  phase="";ready=false;thread=run=pending=null;title="New chat";toolStatus="";
  follow(null);keys.clear();timeline.clear();hidePrompts();error(null);useDefault();
  message.value="";autosize();render();message.focus();
}
function resume(row){
  $("recent-chats").close();reset();
  driver.value=row.driver||"codex";
  workspace=row.workspace;thread=row.thread;run=row.run||null;title=row.title||"Saved chat";
  const match=defaultRoute&&models.find(m=>m.id===defaultRoute.model&&m.harness===driver.value);
  const preferred=row.model||match?.id||(driver.value==="claude"?claudeDefault:"gpt-6.3-astra");
  options(preferred,row.effort||(match?.id===preferred?defaultRoute.effort:undefined));
  if(!current()){reset();error("This client has no available models.");return;}
  if((row.model?model.value!==row.model:!match)||(row.effort&&row.effort!==effort.value)){
    askRoute(true);return;
  }
  void openChat();
}
async function choose(){
  if(phase||thread||run)return;
  const token=key;
  try{
    const selected=await invoke("choose_workspace");
    if(token!==key||phase||thread||run)return;
    if(selected){workspace=selected;historyPanel?.reset();recall?.reset();observeConnections();error(null);}
    else if(!workspace && $("chat-error").hidden){
      error("Choose a folder to start this chat. You can also run fern desktop from your project.");
    }
    render();message.focus();
  }
  catch(reason){error(reason);}
}
async function start(){
  const info=await invoke("chat_info");
  document.dispatchEvent(new CustomEvent("fern-scope",{detail:info}));
  document.addEventListener("keydown",event=>{
    if(event.defaultPrevented||composing(event)||document.querySelector("dialog[open],.picker-list")||!$("terminal").hidden)return;
    // A held key must not stop the turn that follows.
    if(event.key==="Escape" && phase && !prompts.size && (phase!=="stop"||stopLater)){
      event.preventDefault();
      if(!event.repeat)void interrupt();
    }
    if(event.key==="," && (event.metaKey||event.ctrlKey)){event.preventDefault();$("settings").click();}
    if(event.ctrlKey && event.key==="o"){event.preventDefault();timeline.expand();}
    if((event.metaKey||event.ctrlKey) && event.key==="n" && !phase){event.preventDefault();reset();}
  });
  workspace=info.workspace;
  // The picker combines all harnesses. Put Opus first for Claude without changing the saved route.
  models=info.models.sort((a,b)=>Number(b.id===claudeDefault)-Number(a.id===claudeDefault));
  initTheme($("appearance"));
  historyPanel=initHistory(body=>local("ledger",body));
  recall=initRecall({mount:$("recall"),transcript:$("messages"),stats:$("memory-impact"),
    request:body=>local("memory",body),recipient:()=>driverName()+" · "+current()?.name});
  memory=initMemory($("learning"),async body=>{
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
  });
  $("settings").addEventListener("click",()=>{
    if($("learning-panel").open){void memory.refresh();void recall.summary();}
  });
  $("preferences").addEventListener("close",()=>{if(!phase&&workspace)recall.draft(message.value);});
  $("learning-panel").ontoggle=()=>{if($("learning-panel").open){void memory.refresh();void recall.summary();}};
  initConnections($("connections"),async harness=>{
    if(!workspace)return {state:"workspace"};
    const original=workspace;
    const list=await invoke("discover_connections",{workspace,harness});
    if(original!==workspace)throw new Error("Workspace changed.");
    handoffs.observe(list);
    return list;
  });
  const wake=()=>document.dispatchEvent(new CustomEvent("fern-available"));
  handoffs=createHandoffs({
    mount:$("handoffs"),error,text:info.handoff,
    answer:({request,client})=>invoke("chat_handoff",{key,request,client,action:client?"approve":"decline"}),
    stop:({request})=>invoke("chat_handoff",{key,request,action:"stop"}),
    deliver:report=>{
      // Keep the result local until the user chooses to share this particular reply.
      const original=key, panel=text("details","","handoff-result");
      const review=text("summary","Handoff result · Review before sharing");
      const share=text("button","Send update to "+driverName());
      share.type="button";
      share.onclick=()=>{
        if(!ready||key!==original||share.disabled)return;
        share.disabled=true;
        if(!queue.enqueue(report,"handoff")){share.disabled=false;error("Could not queue this result.");return;}
        share.textContent="Added to this conversation";
      };
      const setup=text("button","Set up access for "+driverName());
      setup.type="button";setup.onclick=()=>{$("settings").click();$("connections-panel").open=true;};
      panel.append(review,text("pre",report),share,setup);panel.open=true;
      $("messages").append(panel);
      return true;
    },
    changed:()=>{busyState();updateCompose();if(!handoffs.size)wake();}
  });
  attachments=initImages($("attachments"),$("chat"),message,updateCompose);
  queue=createFollowups({
    mount:$("outbox"),
    send:async ({text,images,origin},binding)=>{
      if(binding.key!==key||binding.run!==run||!ready||pending!==null||phase||prompts.size||handoffs.size)
        throw new Error("Wait for the current turn to finish.");
      pending=text;source=origin;fromQueue=true;inFlightImages=images||[];
      await send();
    },
    steer:({id,text,images,turn,origin},binding)=>new Promise((resolve,reject)=>{
      if(binding.key!==key||binding.run!==run||turn!==activeTurn||!canSteer()||prompts.size){
        reject(new Error("Steering unavailable."));return;
      }
      steering={id,text,turn,origin,resolve,reject};
      updateCompose();
      action({type:"steer",turn,id,text,images}).catch(reason=>{
        if(steering?.id===id){steering=null;reject(reason);render();}
      });
    }),
    settled:(id,result)=>document.dispatchEvent(new CustomEvent("fern-delivery",{detail:{id,result}})),
    changed:({count})=>{
      queued=count;
      if(!count)wake();
      for(const id of ["model","effort"])$(id).disabled=!!phase||!!count||!!handoffs.size;
      updateCompose();
    },
  });
  // Workers' messages for this chat's lead take the follow-up path once the person's own
  // follow-ups and decisions are clear. Both Codex and Claude can take live input.
  document.addEventListener("fern-deliver",({detail})=>{
    if(detail.run!==run||!ready||queued||reviewing||pending!==null||prompts.size||handoffs.size||steering)return;
    if(phase&&!canSteer())return;
    // Codex persists relays as user input. Keep them identifiable when resuming a chat.
    const body='<fern source="workers">\n'+detail.text+'\n</fern>';
    detail.id=queue.submit(body,[],"worker",detail.label);
  });
  document.addEventListener("fern-note",({detail})=>{
    if(detail.run!==run||!ready)return
    detail.delivery=new Promise((resolve,reject)=>{
      if(!queue.submit(detail.text,[],"user","",resolve))reject(Error("The chat is unavailable."))
    })
  })
  let saved
  try{saved=JSON.parse(localStorage.getItem(routeKey))}catch{}
  defaultRoute=defaultFor(models,saved)
  useDefault()
  if(saved?.model && !saved.revised && defaultRoute){
    saveRoute()
    if(saved.model!==defaultRoute.model)receipt("New chats now use "+current().name+" · "+effortName()+". Change this in Settings.")
  }
  $("settings-done").onclick=()=>{
    if($("preferences").hasAttribute("data-routing"))$("settings-done").value="send";
    else $("settings-done").value="";
  };
  model.onchange=()=>{
    const changed=driver.value!==current()?.harness;
    driver.value=current()?.harness||"codex";
    efforts(models,model.value,"effort",current()?.defaultEffort);
    if(changed)toolStatus="";
    if(!$("preferences").hasAttribute("data-routing"))saveRoute();
    recall.clear();
    routeChanged();
    error(null);render();
  };
  effort.onchange=()=>{if(!$("preferences").hasAttribute("data-routing"))saveRoute();routeChanged();render();};
  keys=promptKeys(message,{
    attach:["Attach an image",()=>attachments.browse()],
    settings:["Open Settings",()=>$("settings").click()],
    model:["Model and settings",()=>$("settings").click()],
    resume:["Recent chats",()=>phase?error("Finish this reply before switching chats."):$("recents").click()],
    new:["Start a new chat",()=>phase?error("Finish this reply before starting a new chat."):reset()],
    tools:["Interactive clients and tools",()=>{$("settings").click();$("advanced").open=true;}],
    transcript:["Expand or collapse tool calls",()=>timeline.expand()]
  },()=>phase!=="opening");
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
  try{
    const list=JSON.parse(localStorage.getItem(historyKey));
    if(Array.isArray(list))recents=list.filter(row=>typeof row?.thread==="string"&&typeof row.workspace==="string");
  }catch{ /* Opening a thread by ID still works. */ }
  await window.__TAURI__.event.listen("chat-event",({payload})=>receive(payload));
  await setupConsole(info,{driverName,workspace:()=>workspace,error,returned:()=>{follow(run);render();message.focus();}});
  $("compose").onclick=reset;
  $("escape").onclick=()=>{if(phase)void interrupt();};
  $("reconnect").onclick=()=>{if(!phase&&!ready&&thread){$("preferences").close();void openChat();}};
  $("end-grants").onclick=()=>{
    if(!ready)return;
    $("preferences").close();
    reset();
  };
  $("folder").onclick=choose;
  $("recents").onclick=()=>{
    const list=$("chat-list");
    list.replaceChildren();
    if(!recents.length)list.append(text("p","Chats opened in Fern will appear here."));
    for(const row of recents){
      const button=text("button",row.title||"Saved chat");
      button.append(text("small",[models.find(m=>m.id===row.model)?.name,row.workspace].filter(Boolean).join(" · ")));button.onclick=()=>resume(row);list.append(button);
    }
    $("recent-chats").showModal();
  };
  $("resume-thread").onsubmit=async e=>{
    e.preventDefault();
    const id=$("thread-id");
    if(!/^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id.value.trim())){
      id.setCustomValidity("Enter a complete Codex thread ID.");id.reportValidity();return;
    }
    const path=await invoke("choose_workspace");
    if(path)resume({workspace:path,thread:id.value.trim()});
  };
  $("thread-id").oninput=()=>{ $("thread-id").setCustomValidity(""); };
  message.addEventListener("compositionstart",()=>{composingDraft=true;updateCompose();});
  message.addEventListener("compositionend",()=>{
    composingDraft=false;updateCompose();
    queueMicrotask(restoreFailed);
  });
  message.oninput=()=>{
    autosize();keys.input();updateCompose();
    if(!handoffs.size&&workspace)recall.draft(message.value);
    else recall.clear();
  };
  const mac=/Mac/.test(navigator.platform);
  message.setAttribute("aria-description","Enter to send or steer. "+(mac?"Command":"Control")+
    " Enter to interrupt and send. Shift Enter for a new line. Escape stops a response. Drop or paste images.");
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
  async function submit(replace){
    if(!canSend()||keys.select()||!supportedImages())return;
    // While Stop waits for a compaction, a new message waits in the list and keeps the composer free.
    const immediate=replace||phase==="stop"&&!stopLater;
    if(immediate&&handoffs.size){error("Finish the handoff before sending.");return;}
    if(!immediate&&(phase||(queued&&!queue.paused)||handoffs.size)){
      const value=message.value;
      try{
        const answer=quoted(value)
        if(!queue.submit(answer.text,attachments.values(),"user","",answer.settled))return
        answer.accept?.()
        attachments.clear();
        if(message.value===value)message.value="";
        message.oninput();restoreFailed();
      }catch(reason){error(reason);}
      return;
    }
    if(needsRoute&&!thread&&!run){askRoute();return;}
    const token=key;
    if(!workspace)await choose();
    if(!workspace||token!==key||!canSend()||phase&&!immediate)return;
    const original=message.value, images=attachments.values(), turn=submission;
    reviewing=true;updateCompose();busyState();
    let chosen;
    try{
      chosen=await recall.prepare(original);
      if(token!==key||phase&&(!immediate||turn!==submission)||handoffs.size||composingDraft||
        original!==message.value||attachments.busy()||JSON.stringify(images)!==JSON.stringify(attachments.values()))return;
    }catch(reason){error(reason);return;}
    finally{reviewing=false;updateCompose();busyState();}
    const answer=quoted(original)
    if(chosen?.wire && answer.accept)chosen.wire=answer.text+chosen.wire.slice(original.length)
    const draft={original:answer.text,images,chosen,draft:original,settled:answer.settled}
    answer.accept?.()
    if(!phase)return sendDraft(draft);
    sendAfterStop=draft;
    if(phase==="turn")await interrupt();
    else render();
  }
  if(info.problem)error(info.problem);
  render();message.focus();
}
start().catch(error);
