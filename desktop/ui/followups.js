// Follow-ups written during a turn wait here and leave in order, one per finished turn.
// Each stays listed until the client names the turn that took it. Without that, only the
// person can send it again. Drafts stay in memory and storage never gets their text.
//
// The chat calls
//   bind({key,run,thread})  before state() and when any of them changes. null leaves the chat.
//   state({busy,approval,connected,canSteer})  with what the chat can do now. Repeats are free.
//   enqueue(text) or steer(text)  and clears the composer only if it gets an ID back.
//   delivered(turn)  for every "sent" event, including messages from the composer.
//   completed(), failed(reason) or pause()  when a turn finishes, fails or is stopped.
// The outbox calls
//   send({id,text},binding)  to start a turn. Resolving is not proof of delivery.
//   steer({id,text,turn},binding)  which resolves to the turn ID that took the text and
//     rejects only if the client refused it. An empty result counts as unconfirmed.
//   changed({count,hold})  when the number waiting or the reason changes. A hold of
//     "offline" means the next message only needs the chat to be opened again.
const storageKey="fern.followups.v1";
const pauses={
  stopped:"Paused because you pressed Stop",
  failed:"Paused after an error",
  ended:"Paused because the last turn did not finish",
  left:"Paused when you left this chat"
};
const moving={sending:"Sending…",steering:"Sending to the current turn…"};
const holds={...pauses,...moving,
  unconfirmed:"Check the first follow-up to continue",
  missing:"Write the first follow-up again to continue",
  offline:"Waiting for this chat to connect",
  approval:"Waiting for your answer above",
  busy:"Next one sends after this turn",
  editing:"Waiting for your edit"
};
const notes={...moving,unconfirmed:"Delivery not confirmed."};
const checkFirst="Check the chat before sending it again.";
const notSteered="The current turn did not take this. It is still queued.";

const el=(tag,value="",cls="")=>{
  const node=document.createElement(tag);
  node.textContent=value;
  node.className=cls;
  return node;
};
const set=(node,value)=>{if(node.textContent!==value)node.textContent=value;};
const idle=()=>({busy:false,approval:false,connected:false,canSteer:false});

// WebKit sends the Enter that commits a composition after compositionend. It has
// isComposing false, so only the legacy key code tells it from a real Enter.
export const composing=event=>event.isComposing||event.keyCode===229;

// The thread identifies a chat across restarts, then the run. An unopened chat has
// neither, so it matches by connection or as another try at opening the same draft.
const sameChat=(a,b)=>{
  if(a.scope!==b.scope)return false;
  if(a.scope&&a.run&&b.run&&a.run!==b.run)return false;
  return a.thread&&b.thread?a.thread===b.thread:a.run&&b.run?a.run===b.run:
    a.key===b.key||!(a.run||a.thread||b.run||b.thread);
};

function preview(text){
  const line=text.trim().slice(0,600).replace(/\s+/g," ");
  return line.length<=240?line:line.slice(0,240).replace(/[\ud800-\udbff]$/,"")+"…";
}
function describe({text,at,chars,status,note}){
  const lost=text===null?"Queued "+new Date(at).toLocaleString([],{dateStyle:"medium",timeStyle:"short"})+
    " · "+chars.toLocaleString()+(chars===1?" character.":" characters."):"";
  return [lost,notes[status],note].filter(Boolean).join(" ");
}

function load(){
  try{
    return JSON.parse(localStorage.getItem(storageKey))
      .filter(row=>(row?.run||row?.thread)&&Array.isArray(row.items));
  }catch{return [];}
}
// A time and a length help someone recognize a lost draft without revealing it.
function save(chat){
  if(!chat.run&&!chat.thread)return;
  const items=chat.items.map(({id,at,text,chars,status})=>
    ({id,at,chars:text?.length??chars,sent:status!=="queued"}));
  const entry=items.length?{run:chat.run,thread:chat.thread,scope:chat.scope,items}:null;
  const record=JSON.stringify(entry);
  if(record===chat.saved)return;
  chat.saved=record;
  const rest=load().filter(row=>!sameChat(row,chat));
  try{localStorage.setItem(storageKey,JSON.stringify((entry?[entry,...rest]:rest).slice(0,32)));}
  catch{ /* The list still works until Fern closes. */ }
}

export function createFollowups({mount,send,steer,changed=()=>{}}) {
  const rows=new Map(), parked=[];
  let chat=open({key:null,run:null,thread:null}), live=idle();
  let turn=null;    // {id,busy,over} from the first sign of a turn until the chat is idle.
  let flight=null;  // The one follow-up handed over and not yet accounted for.
  let seen="", serial=0, scheduled=false, shown={count:0,hold:""};

  const title=el("strong"), status=el("span"), resume=el("button","Resume"), list=el("ol");
  const heading=el("div","","followups-head");
  status.setAttribute("role","status");
  list.setAttribute("role","list");
  resume.type="button";
  resume.onclick=()=>{chat.paused="";flush();focusRow(0);};
  heading.append(title,status,resume);
  mount.classList.add("followups");
  mount.setAttribute("role","region");
  mount.setAttribute("aria-label","Follow-ups");
  mount.hidden=true;
  mount.append(heading,list);

  function open(binding){
    const index=parked.findIndex(row=>sameChat(row,binding));
    if(index>=0)return parked.splice(index,1)[0];
    const items=load().find(row=>sameChat(row,binding))?.items??[];
    return {...binding,paused:"",saved:"null",items:items.filter(item=>typeof item?.id==="string")
      .map(({id,at,chars,sent})=>({id,at:Number(at)||0,chars:Number(chars)||0,text:null,
        ...(sent===false?{status:"queued",note:""}:{status:"unconfirmed",note:checkFirst})}))};
  }
  const running=()=>live.busy&&live.connected;
  const steerable=()=>live.canSteer&&!live.approval&&!!turn?.id&&!turn.over&&!flight;
  const pauseFor=why=>{if(chat.items.length)chat.paused||=why;};
  function unconfirm(item,reason){
    item.status="unconfirmed";item.note=String(reason?.message||reason||checkFirst);
    if(flight===item)flight=null;
  }
  function drop(item,owner=chat){
    owner.items=owner.items.filter(row=>row!==item);
    if(!owner.items.length)owner.paused="";
    if(flight===item)flight=null;
  }
  // The one answer to "why not now", for both sending and the status line.
  function hold(){
    const [head]=chat.items;
    if(!head)return "";
    if(flight)return flight.status;
    if(head.status==="unconfirmed")return "unconfirmed";
    if(head.text===null && head.draft===undefined)return "missing";
    if(chat.paused)return chat.paused;
    if(!live.connected)return "offline";
    if(live.approval)return "approval";
    if(turn)return "busy";
    return head.draft===undefined?"":"editing";
  }
  // The chat reports several things per event. Wait until it has said all of them.
  function update(){
    if(scheduled)return;
    scheduled=true;queueMicrotask(flush);
  }
  function flush(){
    scheduled=false;
    if(turn && !running() && (turn.busy||turn.over)){
      if(flight)unconfirm(flight);
      if(!turn.over)pauseFor("ended");
      turn=null;
    }
    if(chat.items.length && !hold())void startTurn(chat.items[0]);
    save(chat);paint();
  }
  // Record the attempt first. After a crash the message is in doubt, not unsent.
  function handOver(item,status){
    Object.assign(item,{status,note:"",attempt:{}});
    flight=item;save(chat);
    return {key:chat.key,run:chat.run,thread:chat.thread};
  }
  async function startTurn(item){
    const binding=handOver(item,"sending"), {attempt}=item;
    turn={};
    try{await send({id:item.id,text:item.text},binding);}
    catch(reason){if(flight===item && item.attempt===attempt)failed(reason);}
  }
  async function steerTurn(item){
    const owner=chat, binding=handOver(item,"steering"), {attempt}=item;
    let took=null,refused=false;
    try{took=await steer({id:item.id,text:item.text,turn:turn.id},binding);}
    catch{refused=true;}
    // The turn, the connection or the person may have moved on before this answer.
    if(item.attempt!==attempt)return;
    if(took)drop(item,owner);
    else if(refused && binding.key===chat.key && live.connected){
      Object.assign(item,{status:"queued",note:notSteered});
      if(flight===item)flight=null;
    }else if(flight===item)unconfirm(item);
    save(owner);update();
  }
  function add(text){
    if(chat.key===null||!text?.trim())return null;
    const at=Date.now(), item={id:at.toString(36)+"-"+(++serial),at,text,note:"",status:"queued"};
    chat.items.push(item);update();
    return item;
  }

  function bind(binding){
    const {key,run,thread}=binding??{};
    const next={key:key??null,run:run||null,thread:thread||null,scope:binding?.scope};
    const stays=!!binding && sameChat(chat,next);
    if(stays && next.key===chat.key && next.run===chat.run && next.thread===chat.thread)return;
    if(!stays || next.key!==chat.key){
      // Nothing can answer for the old connection any more.
      if(flight)unconfirm(flight);
      if(!stays)pauseFor("left");
      else if(turn && !turn.over)pauseFor("ended");
      if(!stays){
        save(chat);
        if(chat.items.length && (chat.run||chat.thread))parked.push(chat);
        chat=open(next);
      }
      live=idle();turn=null;seen="";
    }
    Object.assign(chat,next);
    update();
  }
  function state(next){
    const before=live, was=running();
    live={...before};
    for(const name of Object.keys(live))if(next[name]!==undefined)live[name]=!!next[name];
    if(running() && !was){
      // Handing over a follow-up already opened its turn. Any other turn is new.
      if(!turn||turn.busy||turn.over)turn={};
      turn.busy=true;
    }
    if(Object.keys(live).some(name=>live[name]!==before[name]))update();
  }
  function delivered(id){
    if(!id||id===seen)return;
    seen=id;
    if(turn)turn.id=id;
    if(flight?.status==="sending")drop(flight);
    update();
  }
  function completed(){
    // A turn cannot finish before the client has named it.
    if(!turn||flight?.status==="sending")return;
    turn.over=true;update();
  }
  function failed(reason){
    if(flight)unconfirm(flight,reason);
    if(turn)turn.over=true;
    pauseFor("failed");update();
  }
  // Only what is already waiting pauses. A message written after Stop is a new decision.
  function pause(){
    if(turn?.busy)turn.over=true;
    pauseFor("stopped");update();
  }

  // Keep the keyboard in the list, and return it to the composer when the list is empty.
  function focusRow(index){
    const item=chat.items[Math.min(index,chat.items.length-1)], row=rows.get(item?.id);
    const target=!row?document.getElementById("message"):item.draft===undefined?row.node:row.field;
    target?.focus({preventScroll:true});
  }
  function build(item){
    const node=el("li"), entry=el("div","","entry"), body=el("p"), note=el("small");
    const field=el("textarea"), actions=el("div","","actions");
    const action=(label,click)=>{
      const button=el("button",label);
      button.type="button";
      button.onclick=()=>{
        // A click can land after the message has left.
        const index=chat.items.indexOf(item);
        if(index<0||item===flight)return;
        click();flush();focusRow(index);
      };
      actions.append(button);
      return button;
    };
    const again=action("Send again",()=>{
      Object.assign(item,{status:"queued",note:""});chat.paused="";
    });
    const now=action("Steer now",()=>{if(steerable())void steerTurn(item);});
    now.title="Pass this to the running turn. Fern cannot tell if the model uses it.";
    // Once the text can change, a late answer about the old text no longer applies.
    const edit=action("Edit",()=>{item.draft=item.text??"";item.attempt=null;});
    const keep=action("Save",()=>{
      if(!item.draft?.trim())return;
      item.text=item.draft;delete item.draft;
    });
    const cancel=action("Cancel",()=>{delete item.draft;});
    const remove=action("Remove",()=>drop(item));
    node.tabIndex=-1;
    field.rows=3;field.maxLength=131072;field.hidden=true;
    field.oninput=()=>{item.draft=field.value;keep.disabled=!field.value.trim();};
    field.onkeydown=event=>{
      // Escape stops the turn anywhere else in the window.
      if(composing(event)||event.key==="Escape")event.stopPropagation();
      if(composing(event))return;
      if(event.key==="Escape"){event.preventDefault();cancel.onclick();}
      if(event.key==="Enter"&&!event.shiftKey){
        event.preventDefault();
        if(!event.repeat)keep.onclick();
      }
    };
    entry.append(body,note);node.append(entry,field,actions);list.append(node);
    return {node,entry,body,note,field,again,now,edit,keep,cancel,remove};
  }
  function draw(row,item,index){
    const editing=item.draft!==undefined, resting=item!==flight && !editing, lost=item.text===null;
    row.node.dataset.status=lost?"missing":item.status;
    row.entry.hidden=editing && !lost;
    set(row.body,lost?"Fern does not keep follow-up text after it closes":preview(item.text));
    set(row.note,describe(item));
    row.note.hidden=!row.note.textContent;
    // Leave the value of an open editor alone. Setting it would break a composition.
    if(editing && row.field.hidden)row.field.value=item.draft;
    row.field.hidden=!editing;
    row.again.hidden=!resting||lost||item.status!=="unconfirmed";
    row.now.hidden=!resting||lost||item.status!=="queued"||!live.canSteer;
    row.now.disabled=!steerable();
    row.edit.hidden=row.remove.hidden=!resting;
    row.keep.hidden=row.cancel.hidden=!editing;
    row.keep.disabled=!item.draft?.trim();
    set(row.edit,lost?"Write again":"Edit");
    const place=" follow-up "+(index+1);
    row.field.setAttribute("aria-label","Edit"+place);
    for(const button of [row.again,row.now,row.edit,row.keep,row.cancel,row.remove])
      button.setAttribute("aria-label",button.textContent+place);
  }
  function paint(){
    const why=hold(), count=chat.items.length;
    let adrift=false;
    for(const [id,{node}] of rows)if(!chat.items.some(item=>item.id===id)){
      adrift||=node.contains(document.activeElement);
      node.remove();rows.delete(id);
    }
    chat.items.forEach((item,index)=>{
      if(!rows.has(item.id))rows.set(item.id,build(item));
      draw(rows.get(item.id),item,index);
    });
    mount.hidden=!count;
    mount.dataset.hold=why;
    set(title,count+(count===1?" follow-up":" follow-ups"));
    set(status,holds[why]??"");
    resume.hidden=!Object.hasOwn(pauses,why);
    if(adrift)focusRow(0);
    if(count===shown.count && why===shown.hold)return;
    shown={count,hold:why};changed({...shown});
  }

  return {bind,state,pause,delivered,failed,completed,
    enqueue:text=>add(text)?.id??null,
    steer(text){
      const item=add(text);
      if(!item)return null;
      if(steerable())void steerTurn(item);
      else item.note=notSteered;
      return item.id;
    }
  };
}
