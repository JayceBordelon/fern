import {Timeline} from "./timeline.js";
import {promptKeys} from "./commands.js";
import {setupConsole,efforts,setOptions,sync,follow} from "./console.js";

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
let recents=[],toolStatus="";
const prompts=new Map();
const timeline=new Timeline({
  formatError(){
    void invoke("render_failed",{driver:driver.value}).catch(()=>{});
    error("Showing plain text because formatting failed.");
  },
  restore(value){
    if(pending)return;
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
function options(preferred,level){
  const rows=models.filter(m=>!(thread||run)||m.harness===driver.value);
  setOptions(model,rows.map(m=>({...m,name:m.name+"  ·  "+harnesses[m.harness]})),preferred);
  driver.value=current()?.harness||"codex";
  efforts(models,model.value,"effort",level);
}
const historyKey="fern.threads.v1";
function remember(){
  if(!thread || (title==="New chat" && !items.size))return;
  recents=[{thread,run,workspace,title,driver:driver.value,model:model.value,effort:effort.value},...recents.filter(row=>row.thread!==thread)].slice(0,32);
  try {localStorage.setItem(historyKey,JSON.stringify(recents));} catch { /* History is optional. */ }
}
function render(){
  const busy=!!phase;
  const before=$("chat").classList.contains("empty");
  const rect=before && busy ? $("composer").getBoundingClientRect() : null;
  $("subject").textContent=title;
  const pinned=!!run||!!thread;
  message.readOnly=!!pending;
  const hint=driver.value==="agy"?"Approvals in the interactive client":toolStatus;
  $("driver-state").textContent=[workspace?.split("/").filter(Boolean).at(-1),hint].filter(Boolean).join(" · ");
  $("driver-state").title=[workspace,hint].filter(Boolean).join(" · ");
  $("scope-hint").textContent=pinned?"Start a new chat to change the workspace or client.":"The model selects the client automatically.";
  $("settings").firstElementChild.textContent=[current()?.name,effortName()].filter(Boolean).join(" · ");
  $("settings").title=driverName()+" settings";
  $("settings").setAttribute("aria-label","Settings, "+$("settings").firstElementChild.textContent);
  timeline.state(phase,prompts.size>0,driverName());
  $("send").disabled=busy || !message.value.trim() || !model.value;
  $("send").hidden=busy;
  $("stop").hidden=!busy;
  $("stop").disabled=phase==="stop";
  for(const id of ["settings","compose","recents","model","effort"])$(id).disabled=busy;
  const empty=!pinned&&!busy&&!items.size;
  $("welcome").hidden=!empty;
  $("chat").classList.toggle("empty",empty);
  $("folder").disabled=busy||pinned;
  $("folder").lastElementChild.textContent=workspace || "Choose a workspace";
  $("folder").title=workspace||"Choose a workspace";
  sync();timeline.scroll();
  if(rect && !matchMedia("(prefers-reduced-motion: reduce)").matches){
    const delta=rect.top-$("composer").getBoundingClientRect().top;
    $("composer").animate([{transform:"translateY("+delta+"px)"},{transform:"none"}],
      {duration:255,easing:"cubic-bezier(.2,.75,.25,1)"});
  }
}
function hidePrompts(){
  prompts.clear();box.replaceChildren();box.hidden=true;
}
function showPrompt(){
  const entry=prompts.values().next().value;
  box.hidden=!entry;
  if(!entry){box.replaceChildren();return;}
  if(box.dataset.current===String(entry.request) && box.firstChild)return;
  box.dataset.current=entry.request;
  const form=document.createElement("form"), request=entry.request;
  const fields=[];
  const isQuestion=entry.type==="questions";
  const heading={edit:"Allow file changes?",command:"Allow this command?",permissions:"Allow access for this turn?",mcp:"Tool request"};
  form.append(text("strong",isQuestion?"Fern needs your input":heading[entry.kind]));
  if(entry.command)form.append(text("pre",entry.command));
  if(entry.path)form.append(text("small",entry.path));
  if(entry.reason)form.append(text("p",entry.reason));
  for(const q of entry.questions||entry.fields||[]){
    const label=text("label",q.question||q.label||q.id);
    const choices=(q.options||[]).map(option=>typeof option==="string"?option:option.label);
    const input=document.createElement(choices.length&&!isQuestion?"select":"input");
    input.autocomplete="off";input.required=q.required??true;
    if(input.tagName==="SELECT"){
      input.append(new Option("Choose…",""),...choices.map(o=>new Option(o,o)));
    }else if(q.type==="integer" || q.type==="number"){
      input.type="number";input.step=q.type==="integer"?"1":"any";
    }
    label.append(input);form.append(label);fields.push([q.id,input]);
    if(isQuestion && choices.length){
      const list=text("div","","actions");
      for(const option of q.options){
        const choose=text("button",option.label);
        choose.title=option.description||"";
        choose.type="button";choose.onclick=()=>{input.value=option.label;input.focus();};list.append(choose);
      }
      form.append(list);
    }
  }
  const actions=text("div","","actions");
  const decline=text("button",isQuestion?"Skip":"Decline");
  decline.type="button";
  const yes=text("button",isQuestion?"Reply":entry.kind==="permissions"?"Allow for turn":"Allow once","positive");
  async function decide(allow){
    const answers=allow?Object.fromEntries(fields.map(([id,input])=>[id,input.value]).filter(([,v])=>v)):{};
    yes.disabled=decline.disabled=true;
    try{
      await action(isQuestion?{type:"respond",request,answers}:{type:"decide",request,allow,answers});
      prompts.delete(request);showPrompt();render();
    }catch(reason){error(reason);yes.disabled=decline.disabled=false;}
  }
  decline.onclick=()=>void decide(false);
  form.onsubmit=e=>{e.preventDefault();void decide(true);};
  actions.append(decline,yes);form.append(actions);box.replaceChildren(form);
}
const action=value=>invoke("chat_action",{key,action:value});
document.addEventListener("fern-link",({detail:{href}})=>{
  const session=key;
  const open=()=>invoke("open_reference",{key:session,href}).catch(reason=>{
    if(session===key)error(reason);
  });
  if(!/^https:\/\//i.test(href))return open();
  const dialog=$("reference");
  dialog.querySelector("p").textContent=new URL(href).href;
  dialog.returnValue="";
  dialog.onclose=()=>{if(dialog.returnValue==="open" && session===key)void open();};
  dialog.showModal();
});
function autosize(){
  message.style.height="auto";
  message.style.height=Math.min(155,Math.max(46,message.scrollHeight))+"px";
}
function fail(reason){
  timeline.finish("failed");phase="";
  if(pending && !message.value)message.value=pending;
  pending=null;
  hidePrompts();error(reason);autosize();render();
}
async function send(){
  const text=pending;
  phase="turn";timeline.sticky=true;render();
  try{
    await action({type:"send",text,model:model.value,effort:effort.value});
  } catch(reason){fail(reason);}
}
function receive(m){
  if(m.key!==key)return;
  switch(m.type){
    case "ready":
      ready=true;thread=m.thread;run=m.run;
      if(driver.value!=="codex")toolStatus="";
      follow(run);timeline.clear();options(model.value,effort.value);keys.clear();
      for(const item of m.items){timeline.put(item);if(item.role==="user")keys.remember(item.text);}
      if(thread && driver.value!=="codex" && !m.items.length)
        $("messages").append(text("div","Continuing in "+driverName()+". Earlier messages are in the original client.","turn-end"));
      if(m.items.length)title=m.items.find(row=>row.role==="user")?.text.slice(0,64)||title;
      phase="";remember();
      if(pending)void send();
      break;
    case "session":thread=m.id;remember();break;
    case "sent":
      if(pending){
        if(!items.size)title=pending.replace(/\s+/g," ").trim().slice(0,64);
        timeline.put({id:"user-"+m.turn,role:"user",text:pending});
        timeline.begin(pending,current()?.name||driverName(),effortName());
        keys.remember(pending);
        if(message.value===pending){message.value="";autosize();}
        pending=null;remember();
      }
      break;
    case "progress":case "usage":case "plan":timeline.update(m);return;
    case "item":timeline.put(m.item);return;
    case "delta":timeline.put({id:m.id,text:m.text,role:"assistant"},true);return;
    case "tools":toolStatus=m.computer?"Computer use available":"Computer use not reported";break;
    case "questions": case "approval":prompts.set(m.request,m);showPrompt();break;
    case "resolved":prompts.delete(m.request);showPrompt();break;
    case "notice":error(m.message);break;
    case "error":fail(m.message);break;
    case "closed":ready=false;toolStatus="Disconnected";fail(m.message);break;
    case "done":
      hidePrompts();phase="";pending=null;
      timeline.finish(m.status);
      if(m.message || m.status==="failed")error(m.message||"Turn failed.");
      break;
  }
  render();
}
async function openChat(){
  const token=++key;
  phase="opening";ready=false;toolStatus=driver.value==="codex"?"Checking tools":"";render();
  try{await invoke("chat_open",{options:{key,workspace,thread,run,driver:driver.value,model:model.value}});}
  catch(reason){if(key===token){toolStatus="";fail(reason);}}
}
function reset(){
  const old=key++;
  void invoke("chat_close",{key:old}).catch(error);
  phase="";ready=false;thread=run=pending=null;title="New chat";toolStatus="";
  follow(null);keys.clear();timeline.clear();hidePrompts();error(null);options(model.value,effort.value);
  message.value="";autosize();render();message.focus();
}
function resume(row){
  $("recent-chats").close();reset();
  driver.value=row.driver||"codex";
  workspace=row.workspace;thread=row.thread;run=row.run||null;title=row.title||"Saved chat";
  options(row.model||"gpt-6.3-astra",row.effort);
  void openChat();
}
async function choose(){
  if(phase||thread||run)return;
  const token=key;
  try{
    const selected=await invoke("choose_workspace");
    if(token!==key||phase||thread||run)return;
    if(selected){workspace=selected;error(null);}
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
  if(info.gardenOnly){document.body.classList.add("garden-only");return;}
  document.addEventListener("keydown",event=>{
    if(event.defaultPrevented||event.isComposing||document.querySelector("dialog[open],.picker-list")||!$("terminal").hidden)return;
    if(event.key==="Escape" && phase && !prompts.size && phase!=="stop"){event.preventDefault();$("stop").click();}
    if(event.ctrlKey && event.key==="o"){event.preventDefault();timeline.expand();}
    if((event.metaKey||event.ctrlKey) && event.key==="n" && !phase){event.preventDefault();reset();}
  });
  workspace=info.workspace;
  models=info.models;
  options("gpt-6.3-astra","xhigh");
  model.onchange=()=>{
    const changed=driver.value!==current()?.harness;
    driver.value=current()?.harness||"codex";
    efforts(models,model.value,"effort",changed?"xhigh":effort.value);
    if(changed)toolStatus="";
    error(null);render();
  };
  effort.onchange=render;
  keys=promptKeys(message,{
    model:["Model and settings",()=>$("settings").click()],
    resume:["Recent chats",()=>$("recents").click()],
    new:["Start a new chat",reset],
    tools:["Interactive clients and tools",()=>{$("settings").click();$("advanced").open=true;}],
    transcript:["Expand or collapse tool calls",()=>timeline.expand()]
  },()=>!phase);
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
  message.oninput=()=>{autosize();keys.input();$("send").disabled=!!phase||!message.value.trim()||!model.value;};
  message.onkeydown=e=>{
    if(e.isComposing||keys.keydown(e))return;
    if(e.key==="Enter"&&!e.shiftKey){e.preventDefault();if(!phase)$("composer").requestSubmit();}
  };
  $("composer").onsubmit=async e=>{
    e.preventDefault();
    if(phase || !message.value.trim())return;
    if(keys.select())return;
    if(!ready && run && !thread){error("No saved session is available. Start a new chat.");return;}
    const token=key;
    if(!workspace)await choose();
    if(!workspace || phase || token!==key || !message.value.trim())return;
    error(null);pending=message.value;keys.hide();
    if(!ready)await openChat();else await send();
  };
  $("stop").onclick=async()=>{
    if(phase==="opening"){
      const old=key++;phase="";pending=null;toolStatus="";render();
      await invoke("chat_close",{key:old}).catch(error);
    }else{
      phase="stop";render();
      try{await action({type:"stop"});}catch(reason){fail(reason);}
    }
  };
  if(info.problem)error(info.problem);
  render();message.focus();
}
start().catch(error);
