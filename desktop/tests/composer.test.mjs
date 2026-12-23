import assert from "node:assert/strict";
import {registerHooks} from "node:module";
import {test} from "node:test";
import {setImmediate as settle} from "node:timers/promises";

// Run the composer, queue and timeline together. Only the unrelated panels and Tauri are stubs.
function element(localName){
  return {localName,children:[],dataset:{},value:"",selectedOptions:[],hidden:true,
    classList:{add(){},toggle(){},contains:()=>false},
    hasAttribute(name){return Object.hasOwn(this,name);},
    setAttribute(name,value){this[name]=value;},removeAttribute(name){delete this[name];},
    replaceChildren(...children){this.children=[];this.append(...children);},
    append(...children){for(const node of children){if(typeof node==="object")node.parent=this;this.children.push(node);}},
    remove(){this.parent.children=this.parent.children.filter(c=>c!==this);},
    scrollIntoView(){},contains(){return false;},focus(){document.activeElement=this;},querySelectorAll(){return [];},
    get lastElementChild(){return this.children.at(-1);},
    get childNodes(){return this.children;},
    get textContent(){return this.children.map(child=>child.textContent??child).join("");},
    set textContent(value){this.children=value?[value]:[];},
    addEventListener(name,fn){this["on"+name]=fn;},requestSubmit(){void this.onsubmit({preventDefault(){}});}
  };
}
let serial=0;
const liveRun="r"+"a".repeat(32);
const tick=()=>new Promise(resolve=>setTimeout(resolve,10));
async function setup(t,driver="codex",mac=true,live=false){
  const run=live?liveRun:"run", storage=new Map();
  const nodes={},actions=[],events={},opens=[],prepared=[],signals=[];
  globalThis.handoffs={size:0,reset(){}};
  globalThis.recall={clear(){},draft(){},prepare(value){prepared.push(value);},delivered(){},reset(){}};
  const $=id=>nodes[id]??=element("div");
  globalThis.document={body:element("body"),getElementById:$,createElement:element,
    querySelector:()=>null,querySelectorAll:()=>[],addEventListener:(name,fn)=>events[name]=fn,
    dispatchEvent(event){signals.push(event);events[event.type]?.(event);}};
  globalThis.requestAnimationFrame=f=>setTimeout(f,0);
  globalThis.matchMedia=()=>({matches:true});
  globalThis.ResizeObserver=class{observe(){}};
  globalThis.CSS={supports:()=>true};
  Object.defineProperty(globalThis,"navigator",{configurable:true,value:{platform:mac?"MacIntel":"Linux"}});
  Object.defineProperty(globalThis,"localStorage",{configurable:true,value:{
    getItem:key=>key==="fern.defaultRoute.v1"?JSON.stringify({model:"m",effort:"high"}):storage.get(key)??null,setItem:(key,value)=>storage.set(key,value)
  }});
  globalThis.window={__TAURI__:{event:{listen:async(name,fn)=>events[name]=fn},core:{invoke:async(name,args)=>{
    if(name==="chat_info")return {workspace:"/project",models:[
      {harness:driver,id:"m",name:"Fixture",efforts:["high"]},
      ...["claude-fable-5-2","claude-opus-5-6","claude-sonnet-5-6"].map(id=>({id,harness:"claude",name:id,defaultEffort:"medium",efforts:["medium","high","xhigh"]}))
    ]};
    if(name==="chat_open")opens.push(args.options);
    if(name==="chat_action")actions.push(args.action);
    return {};
  }}}};
  t.mock.method(globalThis,"setInterval",()=>1);
  const stubs={
    console:"export const chatButtons=()=>{},setupConsole=()=>{},sync=()=>{},follow=run=>document.dispatchEvent(new CustomEvent('fern-follow',{detail:run})),setOptions=(node,rows,id)=>node.value=id,efforts=(m,id,k,v)=>document.getElementById(k).value=v",
    connections:"export const initConnections=()=>{},observeConnections=()=>{};",
    history:"export const initHistory=()=>({reset(){}});",
    memory:"export const initMemory=()=>({});",
    theme:"export const initTheme=()=>{};",
    handoff:"export const createHandoffs=({changed})=>Object.assign(globalThis.handoffs,{changed});",
    palette:"export const colors={};",
    tree:"export const createTree=()=>({render(){},reset(){}})",
    layout:"export const createLayout=()=>({viewer:{reset(){}}})",
    questions:"export const createQuestions=()=>({update(){},settle(){},reset(){}})",
    recall:"export const initRecall=()=>globalThis.recall;"
  };
  const hook=registerHooks({resolve(specifier,ctx,next){
    if(specifier==="./viewer.js")return {url:new URL("./pane.mjs",import.meta.url).href,shortCircuit:true}
    return next(specifier,ctx)
  },load(url,ctx,next){
    const source=stubs[url.match(/\/ui\/(\w+)\.js$/)?.[1]];
    return source?{format:"module",shortCircuit:true,source}:next(url,ctx);
  }});
  const field=$("message");
  field.form=$("composer");$("folder").append(element("span"));
  try{
    if(live)await import("../ui/app.js?test="+serial);
    await import("../ui/chat.js?test="+(++serial));await settle();
  }finally{hook.deregister();}
  const emit=(type,data={})=>events["chat-event"]({payload:{key:opens.at(-1).key,type,...data}});
  const key=async(text,flags={})=>{
    field.value=text;field.oninput();
    const event={key:"Enter",...flags,preventDefault(){this.prevented=true;}};
    field.onkeydown(event);await settle();return event.prevented;
  };
  const ready=(items=[])=>{
    emit("ready",{run,thread:"thread",items})
    if(live){
      events["live-connection"]({payload:{run,status:"live"}})
      events["live-mail"]({payload:{run,status:"live"}})
    }
  }
  await key("start");ready();emit("sent",{turn:"one"});await settle();
  assert.equal(actions.shift().text,"start");
  const mail=(seq,replay=false)=>{
    const payload={run,replay,msg:{seq,from:"w1",to:"lead",kind:"question",text:"Question "+seq}};
    events["live-msg"]({payload});
    events["live-mail"]({payload});
    if(replay)events["live-mail"]({payload:{run,status:"live"}});
  };
  const mark=()=>JSON.parse(storage.get("fern.lead.v1")??"[]")[0]?.seq;
  if(live)t.after(()=>events["fern-follow"]({detail:""}));
  return {field,actions,emit,key,opens,ready,nodes,signals,prepared,mail,mark,deliver:detail=>events["fern-deliver"]({detail}),escape:(flags={})=>events.keydown({key:"Escape",...flags,preventDefault(){}})};
}

test("Changing model uses its catalog effort and leaves the saved route alone",async t=>{
  const {emit,nodes,actions}=await setup(t,"claude");
  emit("done",{status:"completed"});
  assert.equal(nodes.model.value,"m");
  assert.equal(nodes.effort.value,"high");
  for(const id of ["claude-opus-5-6","claude-sonnet-5-6","claude-fable-5-2"]){
    nodes.model.value=id;nodes.model.onchange();
    assert.equal(nodes["chat-driver"].value,"claude");
    assert.equal(nodes.effort.value,"medium");
    nodes.effort.value="high";nodes.effort.onchange();
    assert.equal(nodes.effort.value,"high");
    assert.deepEqual(actions.splice(0),[{type:"stop"},{type:"stop"}]);
  }
  nodes.compose.onclick();
  assert.equal(nodes.model.value,"m");
  assert.equal(nodes.effort.value,"high");
});

test("The upgrade status lasts until the chat connects or the person cancels",async t=>{
  for(const cancel of [false,true]){
    const {emit,nodes,key,ready,escape,actions}=await setup(t);
    emit("closed",{message:"Gone"});
    await key("try again");
    emit("daemon_wait");
    assert.match(nodes.receipt.textContent,/Waiting for workers/);
    assert.equal(actions.length,0);
    if(cancel)escape();else ready();
    await settle();
    assert.ok(nodes.receipt.hidden);
    assert.equal(actions.length,cancel?0:1);
  }
});

test("Enter steers where supported and a refusal queues the same draft exactly once",async t=>{
  for(const driver of ["codex","claude","agy"]){
    const {key,emit,field,actions}=await setup(t,driver);
    assert.ok(!await key("line",{shiftKey:true}));
    assert.ok(!await key("composing",{keyCode:229}));
    await key("change");
    assert.equal(field.value,"");
    if(driver!=="agy"){
      const steer=actions.shift();
      assert.equal(steer.type,"steer");assert.equal(steer.turn,"one");
      emit("steered",{turn:steer.turn,id:steer.id,ok:false});await settle();
    }
    assert.deepEqual(actions,[]);
    emit("done",{status:"completed"});await settle();
    assert.deepEqual(actions.map(a=>[a.type,a.text]),[["send","change"]]);
  }
});

test("Claude confirms current-turn delivery only at the echo",async t=>{
  const {key,emit,actions,nodes}=await setup(t,"claude");
  await key("one more");
  const [steer]=actions;
  assert.equal(steer.type,"steer");
  assert.match(nodes.outbox.textContent,/one more/);
  assert.doesNotMatch(nodes.receipt.textContent,/delivered/i);
  assert.doesNotMatch(nodes.messages.textContent,/one more/);
  emit("steered",{turn:"one",id:steer.id,ok:true});await settle();
  assert.equal(nodes.outbox.hidden,true);
  assert.equal(nodes.receipt.textContent,"Delivered to current turn");
  emit("done",{status:"completed"});await settle();
  assert.equal(actions.length,1);
});

test("Compaction shows the message at once, frees the composer and never repeats it",async t=>{
  const {actions,emit,field,key,nodes}=await setup(t,"claude");
  emit("done",{status:"completed"});
  await key("long chat");
  assert.equal(actions.shift().text,"long chat");
  assert.equal(field.readOnly,true);
  emit("progress",{phase:"compacting"});
  const shown=()=>nodes.messages.textContent.split("long chat").length-1;
  assert.equal(shown(),1);
  assert.equal(field.value,"");
  assert.equal(field.readOnly,false);
  assert.match(nodes.operation.textContent,/Compacting/);
  await key("next");
  assert.equal(actions.length,0);
  assert.match(nodes.outbox.textContent,/next/);
  emit("progress",{phase:""});
  emit("sent",{turn:"two"});
  assert.equal(shown(),1);
  emit("delta",{id:"two/a",text:"Answer"});
  emit("done",{status:"completed"});await settle();
  assert.match(nodes.messages.textContent,/Answer/);
  assert.equal(actions.shift().text,"next");
});
test("A message stopped or lost during compaction returns to an empty composer",async t=>{
  for(const lost of [false,true]){
    const {actions,emit,field,key,escape}=await setup(t,"claude");
    emit("done",{status:"completed"});
    await key("long chat");actions.length=0;
    emit("progress",{phase:"compacting"});
    if(lost)emit("closed",{message:"Gone"});
    else{
      escape();await settle();
      assert.equal(actions.shift().type,"stop");
      emit("done",{status:"interrupted"});
    }
    await settle();
    assert.equal(field.value,"long chat");
    assert.equal(field.readOnly,false);
  }
});
// The freeze of 2026-12-22. Claude Code 2.1.354 names the message, then compacts for a minute.
test("Stop during compaction waits for the summary and a second Stop ends it",async t=>{
  for(const twice of [false,true]){
    const {actions,emit,field,key,escape,nodes}=await setup(t,"claude");
    emit("done",{status:"completed"});
    await key("long chat");actions.length=0;
    emit("sent",{turn:"two"});emit("progress",{phase:"compacting"});
    assert.equal(nodes.messages.textContent.split("long chat").length-1,1);
    assert.equal(field.value,"");
    assert.equal(field.readOnly,false);
    assert.match(nodes.operation.textContent,/Compacting/);
    assert.doesNotMatch(nodes.metrics.textContent,/starts it over/);
    escape();await settle();
    // A held key repeats. It must not turn one Stop into two.
    escape({repeat:true});await settle();
    assert.deepEqual(actions.splice(0).map(a=>a.type),["stop"]);
    assert.equal(nodes.escape.hidden,true);
    emit("stopping",{after:"compaction"});
    assert.match(nodes.operation.textContent,/Stopping once the context is compacted/);
    assert.match(nodes.metrics.textContent,/summary is kept.*Stop again/);
    assert.equal(nodes.escape.hidden,false);
    // The composer stays free. What is sent now goes out as soon as the turn has stopped.
    assert.equal(field.readOnly,false);
    await key("instead");
    assert.equal(field.value,"");
    assert.match(nodes.outbox.textContent,/instead/);
    assert.equal(actions.length,0);
    if(twice){
      escape({repeat:true});escape();escape();await settle();
      assert.deepEqual(actions.splice(0).map(a=>a.type),["stop"]);
      assert.equal(nodes.escape.hidden,true);
      assert.equal(nodes.operation.textContent,"Stopping…");
    }
    emit("done",{status:"interrupted"});await settle();
    assert.deepEqual(actions.splice(0).map(a=>[a.type,a.text]),[["send","instead"]]);
    // A queued message that has to compact first says so too, and leaves the composer free.
    emit("sent",{turn:"three"});emit("progress",{phase:"compacting"});await settle();
    assert.match(nodes.operation.textContent,/Compacting/);
    assert.equal(nodes.messages.textContent.split("instead").length-1,1);
    assert.equal(nodes.outbox.hidden,true);
    assert.equal(field.readOnly,false);
  }
});
test("A full chat compacts between turns, and a message sent meanwhile shows at once and can come back",async t=>{
  const {actions,emit,field,key,escape,nodes}=await setup(t,"claude");
  emit("done",{status:"completed"});
  emit("compaction",{state:"started"});
  assert.match(nodes.receipt.textContent,/Compacting this long chat now/);
  assert.equal(field.readOnly,false);
  assert.equal(nodes.composer["aria-busy"],"false");
  emit("compaction",{state:"done"});
  assert.equal(nodes.receipt.textContent,"");
  emit("compaction",{state:"started"});
  await key("next");
  assert.equal(actions.shift().text,"next");
  assert.equal(nodes.receipt.textContent,"");
  emit("progress",{phase:"compacting"});
  assert.equal(nodes.messages.textContent.split("next").length-1,1);
  assert.match(nodes.operation.textContent,/Compacting/);
  assert.equal(field.value,"");
  assert.equal(field.readOnly,false);
  escape();await settle();
  assert.equal(actions.shift().type,"stop");
  emit("done",{status:"interrupted"});await settle();
  assert.equal(field.value,"next");
  assert.equal(field.readOnly,false);
  assert.equal(actions.length,0);
});
test("A worker relay joins a compacting turn and waits while the person's message is unconfirmed",async t=>{
  const {actions,emit,key,deliver,nodes}=await setup(t,"claude");
  emit("done",{status:"completed"});
  await key("long chat");actions.length=0;
  // Before Claude has the message, a relay must not take the turn or stop it.
  const early={run:"run",text:"w1 note",label:"For the orchestrator: w1’s note",id:null};
  deliver(early);await settle();
  assert.equal(early.id,null);
  assert.equal(actions.length,0);
  emit("sent",{turn:"two"});emit("progress",{phase:"compacting"});
  const relay={run:"run",text:"w1 note",label:"For the orchestrator: w1’s note",id:null};
  deliver(relay);await settle();
  assert.ok(relay.id);
  assert.deepEqual(actions.map(a=>[a.type,a.turn]),[["steer","two"]]);
  assert.match(actions[0].text,/^<fern source="workers">\nw1 note/);
  assert.equal(nodes.messages.textContent.split("long chat").length-1,1);
});
test("Claude's late echo opens a new turn without resending or losing either answer",async t=>{
  for(const interrupt of [false,true]){
    const {key,emit,actions,nodes}=await setup(t,"claude");
    emit("item",{item:{role:"assistant",id:"final",text:"Original answer"}});
    await key("one more");
    const [steer]=actions;
    if(interrupt)await key("instead",{metaKey:true});
    emit("done",{status:"completed",continuing:true});await settle();
    assert.match(nodes.outbox.textContent,/one more/);
    assert.doesNotMatch(nodes.receipt.textContent,/delivered/i);
    assert.equal(actions.length,interrupt?2:1);
    emit("sent",{turn:"two",steer:steer.id});await settle();
    assert.equal(nodes.outbox.hidden,true);
    assert.doesNotMatch(nodes.receipt.textContent,/current turn/);
    emit("item",{item:{role:"assistant",id:"next",text:"Next answer"}});
    emit("done",{status:"completed"});await settle();
    assert.match(nodes.messages.textContent,/Original answer.*one more.*Next answer/);
    assert.deepEqual(actions.map(a=>a.type==="send"?a.text:a.type),interrupt?["steer","interrupt","interrupt","instead"]:["steer"]);
  }
});

test("Worker relays steer Claude and Codex and stay out of user bubbles",async t=>{
  for(const driver of ["claude","codex"]){
    const {deliver,emit,actions,nodes}=await setup(t,driver);
    const detail={run:"run",text:"worker note",label:"From a worker"};
    deliver(detail);
    assert.ok(detail.id);
    assert.equal(actions[0].type,"steer");
    assert.deepEqual(actions[0].images,[]);
    assert.equal(actions[0].text,'<fern source="workers">\nworker note\n</fern>');
    if(driver==="claude"){
      emit("done",{status:"completed",continuing:true});
      emit("sent",{turn:"two",steer:detail.id});
    }else emit("steered",{id:detail.id,turn:"one",ok:true});
    emit("done",{status:"completed"});await settle();
    assert.equal(nodes.outbox.hidden,true);
    assert.doesNotMatch(nodes.messages.textContent,/worker note/);
  }
});

test("Only the latest user steer owns the receipt across delayed Codex echoes",async t=>{
  const {deliver,emit,actions,nodes,key}=await setup(t);
  const ack=action=>emit("steered",{id:action.id,turn:"one",ok:true});
  const echo=action=>emit("included",{id:action.id,turn:"one"});
  await key("first");
  const first=actions.shift();
  ack(first);await settle();
  const worker={run:"run",text:"Worker update"};
  deliver(worker);
  const relay=actions.shift();
  echo(relay);ack(relay);await settle();
  assert.doesNotMatch(nodes.messages.textContent,/Worker update/);
  assert.equal(nodes.receipt.textContent,"Delivered to current turn");
  await key("second");
  const second=actions.shift();
  ack(second);await settle();
  echo(first);
  assert.equal(nodes.receipt.textContent,"Delivered to current turn");
  echo(second);
  assert.equal(nodes.receipt.textContent,"Applied to current turn input");
  await key("third");
  const third=actions.shift();
  echo(third);ack(third);await settle();
  assert.equal(nodes.receipt.textContent,"Applied to current turn input");
  emit("done",{status:"completed"});
  assert.equal(nodes.receipt.textContent,"Follow-up included in this turn.");
});

test("A follow-up confirmed after its turn ended stays visible",async t=>{
  const {emit,actions,nodes,key}=await setup(t);
  await key("second");
  const [steer]=actions;
  emit("done",{status:"completed"});await settle();
  assert.match(nodes.outbox.textContent,/second/);
  emit("steered",{id:steer.id,turn:"one",ok:true});await settle();
  assert.match(nodes.messages.textContent,/second/);
  assert.equal(nodes.outbox.hidden,true);
  assert.equal(actions.length,1);
});

test("A follow-up that waits for a running step says so",async t=>{
  const {emit,nodes,key}=await setup(t,"claude");
  await key("one more");
  assert.match(nodes.outbox.textContent,/Goes in after the current step/);
  assert.doesNotMatch(nodes.outbox.textContent,/Sending/);
  emit("done",{status:"completed"});
});

test("Interrupt and send also interrupts a follow-up that opens its own turn",async t=>{
  const {emit,actions,nodes,key}=await setup(t,"claude");
  await key("one more");
  const steer=actions.shift();
  await key("instead",{metaKey:true});
  assert.equal(actions.shift().type,"interrupt");
  emit("done",{status:"interrupted",continuing:true});
  emit("sent",{turn:"two",steer:steer.id});await settle();
  assert.equal(actions.shift().type,"interrupt");
  assert.equal(nodes.operation.textContent,"Stopping…");
  emit("done",{status:"interrupted"});await settle();
  assert.equal(actions.shift().text,"instead");
  assert.match(nodes.messages.textContent,/one more/);
});

test("Reconnecting to Claude keeps the conversation on screen",async t=>{
  const {emit,nodes,ready}=await setup(t,"claude");
  emit("item",{item:{role:"assistant",id:"a",text:"Earlier answer"}});
  emit("closed",{message:"Gone"});await settle();
  nodes.preferences.close=()=>{};
  nodes.reconnect.onclick();await settle();
  ready();await settle();
  assert.match(nodes.messages.textContent,/start.*Earlier answer/);
  assert.equal(nodes.messages.textContent.split("original client").length,2);
});

test("A message shown early still gets its own turn after background work",async t=>{
  const {emit,nodes,key}=await setup(t,"claude");
  emit("done",{status:"completed"});
  await key("long chat");
  emit("progress",{phase:"compacting"});
  emit("background",{turn:"task"});
  emit("done",{status:"completed",continuing:true});
  emit("sent",{turn:"two"});
  emit("progress",{phase:"thinking"});
  assert.equal(nodes.operation.textContent,"Thinking…");
  emit("item",{item:{role:"assistant",id:"a",text:"Answer"}});
  emit("usage",{input:7,output:3});
  emit("done",{status:"completed"});await settle();
  assert.match(nodes.messages.textContent,/Answer.*Worked for.*↑ 7/);
});

test("A click stops the reply, also while an approval waits",async t=>{
  for(const waiting of [false,true]){
    const {emit,actions,nodes}=await setup(t,"claude");
    if(waiting)emit("approval",{request:1,kind:"command",command:"ls"});
    nodes.escape.onclick();await settle();
    assert.equal(actions.shift().type,"stop");
    nodes.escape.onclick();await settle();
    assert.deepEqual(actions,[]);
  }
});

test("A rejected Claude interrupt leaves the replacement editable and unsent",async t=>{
  const {key,emit,actions,field}=await setup(t,"claude");
  await key("instead",{metaKey:true});
  emit("interrupt_failed",{message:"Claude could not interrupt this turn."});
  assert.equal(field.readOnly,false);
  assert.equal(field.value,"instead");
  emit("done",{status:"completed"});await settle();
  assert.deepEqual(actions,[{type:"interrupt"}]);
});

test("Interrupt and send takes precedence over queued drafts on Mac and other platforms",async t=>{
  for(const [driver,mac] of [["codex",true],["claude",false],["agy",true]]){
    const {key,emit,actions,field}=await setup(t,driver,mac);
    if(driver!=="agy")emit("approval",{request:3,kind:"command"});
    await key("waiting");
    await key("instead",mac?{metaKey:true}:{ctrlKey:true});
    assert.deepEqual(actions,[{type:"interrupt"}]);
    await key("instead",{repeat:true,metaKey:mac,ctrlKey:!mac});
    emit("done",{status:"interrupted"});await settle();
    assert.deepEqual(actions.slice(1).map(a=>a.text),["instead"]);
    emit("sent",{turn:"two"});assert.equal(field.value,"");
    emit("done",{status:"completed"});await settle();
    assert.equal(actions.length,2);
  }
});

test("Escape stops only and Enter can send during or after shutdown",async t=>{
  for(const early of [false,true]){
    const {escape,key,emit,field,actions}=await setup(t,"agy");
    await key("waiting");field.value="draft";escape();
    assert.equal(field.readOnly,false);assert.deepEqual(actions,[{type:"stop"}]);
    if(early)await key("draft");
    emit("done",{status:"interrupted"});await settle();
    if(!early){assert.equal(actions.length,1);await key("draft");}
    assert.deepEqual(actions.slice(1).map(a=>a.text),["draft"]);
  }
});

test("A zero-token failure retries once without duplicating the bubble or losing a newer draft",async t=>{
  const {field,actions,emit,nodes}=await setup(t);
  const fail=message=>{
    emit("usage",{input:0,output:0});
    emit("done",{status:"failed",message});
  };
  field.value="work in progress";field.selectionStart=3;field.selectionEnd=7;fail("first");
  assert.deepEqual(actions,[{type:"send",text:"start",images:[],model:"m",effort:"high"}]);
  assert.match(nodes.operation.textContent,/Retrying/);
  assert.doesNotMatch(nodes.messages.textContent,/Failed/);
  emit("sent",{turn:"two"});
  fail("Lead exit code 7.\nNo model access.");
  assert.equal(actions.length,1);
  assert.equal(nodes.messages.children.filter(n=>n.className==="user").length,1);
  assert.match(nodes.messages.lastElementChild.textContent,/exit code 7.*\nNo model access/);
  assert.equal(field.value,"work in progress");
  assert.deepEqual([field.selectionStart,field.selectionEnd],[3,7]);
  assert.equal(field.readOnly,false);
});

test("A dead lead reconnects once with the same thread, ignoring late events",async t=>{
  const {opens,ready,emit,actions,field,nodes,signals}=await setup(t);
  emit("usage",{input:0,output:0});
  emit("closed",{message:"Exited early."});
  assert.equal(opens.length,2);
  assert.equal(opens[1].thread,"thread");assert.equal(opens[1].run,"run");
  emit("closed",{key:opens[0].key,message:"stale"});
  ready();assert.equal(actions[0].text,"start");
  assert.equal(signals.filter(e=>e.type==="fern-chat"&&e.detail.type==="ready").length,2);
  assert.equal(signals.filter(e=>e.type==="fern-follow"&&e.detail==="run").length,2);
  emit("sent",{turn:"again"});
  emit("closed",{message:"Lead exit code 4."});
  assert.equal(opens.length,2);assert.equal(field.value,"start");
  assert.match(nodes.messages.textContent,/exit code 4/);
});

test("A successful retry settles normally and a later prompt can retry independently",async t=>{
  const {key,actions,emit,field,nodes}=await setup(t);
  emit("usage",{input:0,output:0});emit("done",{status:"failed"});
  emit("sent",{turn:"two"});emit("done",{status:"completed"});
  assert.equal(field.value,"");assert.doesNotMatch(nodes.messages.textContent,/Failed/);
  await key("next");
  emit("sent",{turn:"three"});emit("usage",{input:0,output:0});emit("done",{status:"failed"});
  assert.deepEqual(actions.map(a=>a.text),["start","next","next"]);
});

test("A stopped turn, partial reply, approval or nonzero usage is never replayed",async t=>{
  for(const event of [{type:"usage",input:1,output:0},{type:"usage",input:0,output:1},
    {type:"approval",request:3,kind:"command"},{type:"delta",id:"p",text:"Partial"}]){
    const {emit,actions}=await setup(t);
    emit(event.type,event);emit("done",{status:"failed"});
    assert.deepEqual(actions,[]);
  }
  const {escape,actions,emit}=await setup(t);
  escape();emit("done",{status:"failed"});assert.deepEqual(actions,[{type:"stop"}]);
});

test("Missing or partial usage, accepted input and a stored prompt prevent replay",async t=>{
  for(const failure of [{type:"closed"},{type:"done"},{type:"error",retryable:true},{type:"done",accepted:true}]){
    const {emit,actions,opens}=await setup(t);
    if(failure.accepted)emit("usage",{input:0,output:0});
    else if(failure.type==="done")emit("usage",{input:0});
    emit(failure.type,{status:"failed",...failure});
    assert.deepEqual(actions,[]);assert.equal(opens.length,1);
  }
  const {emit,actions,ready,nodes}=await setup(t);
  emit("usage",{input:0,output:0});emit("closed",{message:"Connection lost"});
  ready([{role:"user",text:"start"}]);
  assert.deepEqual(actions,[]);
  assert.match(nodes.messages.textContent,/already in the saved conversation/);
});

test("A saved request names the orchestrator when no disconnect detail arrived",async t=>{
  const {emit,ready,nodes}=await setup(t);
  emit("usage",{input:0,output:0});emit("closed",{});
  ready([{role:"user",text:"start"}]);
  assert.match(nodes.messages.textContent,/The orchestrator disconnected/);
});

test("Claude's confirmed input is never replayed after a zero usage failure",async t=>{
  const {actions,emit}=await setup(t,"claude");
  emit("usage",{input:0,output:0});
  emit("done",{status:"failed",message:"Invalid model."});
  assert.deepEqual(actions,[]);
});

test("Reconnecting for a zero-token retry keeps the same queue running in order",async t=>{
  const {emit,actions,key,ready,nodes}=await setup(t);
  await key("later");
  const steer=actions.shift();
  emit("steered",{turn:"one",id:steer.id,ok:false});await settle();
  await key("and then");
  emit("usage",{input:0,output:0});emit("closed");
  await settle();ready();await settle();
  assert.deepEqual(actions.map(a=>a.text),["start"]);
  assert.doesNotMatch(nodes.outbox.textContent,/Paused/);
  emit("sent",{turn:"retry"});emit("done",{status:"completed"});await settle();
  emit("sent",{turn:"two"});emit("done",{status:"completed"});await settle();
  assert.deepEqual(actions.map(a=>a.text),["start","later","and then"]);
});

test("The failed retry is restored separately after the replacement leaves",async t=>{
  for(const stop of [false,true]){
    const {emit,actions,field,key,escape}=await setup(t);
    emit("usage",{input:0,output:0});emit("done",{status:"failed"});
    emit("sent",{turn:"retry"});
    if(stop)escape();
    await key("replacement",{metaKey:!stop});
    emit("done",{status:"failed",message:"failed again"});await settle();
    assert.deepEqual(actions.map(a=>a.text||a.type),["start",stop?"stop":"interrupt","replacement"]);
    assert.equal(field.value,"replacement");
    emit("sent",{turn:"next"});
    assert.equal(field.value,"start");
  }
});

test("Automatic prompt restoration waits through IME composition",async t=>{
  const {emit,field}=await setup(t);
  emit("usage",{input:0,output:0});emit("done",{status:"failed"});
  emit("sent",{turn:"retry"});
  field.oncompositionstart();
  emit("done",{status:"failed"});
  assert.equal(field.value,"");
  field.value="新しい";field.oncompositionend();await settle();
  assert.equal(field.value,"新しい");
});

test("Escape leaves approvals and Claude's Other editor active",async t=>{
  for(const prompt of [{type:"approval",kind:"command"},
    {type:"questions",claude:true,questions:[{id:"q",question:"Which?",options:[]}]}]){
    const {emit,actions,escape}=await setup(t,"claude");
    emit(prompt.type,{request:5,...prompt});escape();
    assert.deepEqual(actions,[]);
  }
});

test("Immediate sends check slash commands, handoffs and the approved recall text",async t=>{
  for(const stop of [true,false]){
    const {key,emit,actions,escape,field,prepared}=await setup(t);
    if(stop)escape();
    const flags={metaKey:!stop},before=actions.length;
    await key("/transcript",flags);
    assert.equal(actions.length,before);assert.equal(field.value,"");
    globalThis.handoffs.size=1;
    await key("new",flags);
    assert.equal(actions.length,before);assert.equal(field.value,"new");
    globalThis.handoffs.size=0;
    globalThis.recall.prepare=value=>{prepared.push(value);return {wire:value+" with notes"};};
    await key("new",flags);
    assert.equal(prepared.at(-1),"new");
    emit("done",{status:"interrupted"});await settle();
    assert.deepEqual(actions.map(a=>a.text||a.type),[stop?"stop":"interrupt","new with notes"]);
  }
});

test("A refused worker steer starts the next Codex turn and only that receipt saves its sequence",async t=>{
  const {mail,mark,emit,actions,nodes}=await setup(t,"codex",true,true);
  mail(1);await tick();
  const [steer]=actions;
  assert.equal(steer.type,"steer");
  emit("steered",{id:steer.id,turn:"one",ok:false});
  emit("done",{status:"completed"});await tick();
  assert.deepEqual(actions.map(a=>a.type),["steer","send"]);
  assert.equal(actions[1].text,steer.text);
  assert.ok(!(mark()>=1));
  emit("sent",{turn:"two"});await tick();
  assert.equal(mark(),1);
  mail(1,true);await tick();
  assert.equal(actions.length,2);
  assert.doesNotMatch(nodes.messages.textContent,/Question 1/);
});

test("A worker wake waits for Claude's late echo and ignores duplicate replay",async t=>{
  const {mail,mark,emit,actions}=await setup(t,"claude",true,true);
  mail(1);await tick();mail(1,true);
  emit("done",{status:"completed",continuing:true});await tick();
  assert.ok(!(mark()>=1));
  assert.equal(actions.length,1);
  emit("sent",{turn:"two",steer:actions[0].id});await tick();
  assert.equal(mark(),1);
});

test("Reconnect to the same lead keeps mail from the gap and first subscription",async t=>{
  const {mail,mark,emit,actions,ready}=await setup(t,"codex",true,true);
  mail(1,true);await tick();
  assert.match(actions[0]?.text??"",/Question 1/);
  emit("steered",{id:actions[0].id,turn:"one",ok:true});await tick();
  emit("closed",{message:"Disconnected"});mail(2);await tick();
  assert.equal(actions.length,1);
  ready();mail(2,true);mail(3);await tick();
  assert.equal(actions.length,2);
  assert.match(actions[1].text,/Question 2[\s\S]*Question 3/);
  emit("sent",{turn:"two"});await tick();
  assert.equal(mark(),3);
});

test("A held question wakes as soon as the handoff or a blocking follow-up leaves",async t=>{
  const {mail,emit,actions,key,nodes}=await setup(t,"codex",true,true);
  handoffs.size=1;mail(1);await tick();
  assert.equal(actions.length,0);
  handoffs.size=0;handoffs.changed();await tick();
  assert.match(actions[0]?.text??"",/Question 1/);
  emit("steered",{id:actions[0].id,turn:"one",ok:true});await tick();
  await key("wait");
  emit("steered",{id:actions[1].id,turn:"one",ok:false});await tick();
  mail(2);await tick();
  assert.equal(actions.length,2);
  nodes.outbox.lastElementChild.lastElementChild.lastElementChild.lastElementChild.onclick();
  await tick();
  assert.match(actions[2]?.text??"",/Question 2/);
});

test("Disconnect releases an unconfirmed worker steer for the same lead to take once",async t=>{
  const {mail,mark,emit,actions,ready,nodes}=await setup(t,"claude",true,true);
  mail(1);await tick();
  emit("closed",{message:"Disconnected"});await tick();
  assert.equal(nodes.outbox.hidden,true);
  assert.equal(mark(),undefined);
  ready();mail(1,true);await tick();
  assert.deepEqual(actions.map(a=>a.type),["steer","send"]);
  emit("sent",{turn:"two"});await tick();
  assert.equal(mark(),1);
});

test("A busy chat without steering leaves the relay in the mailbox",async t=>{
  const {mail,emit,nodes,actions}=await setup(t,"agy",false,true)
  mail(1)
  await tick()
  assert.equal(nodes.outbox.hidden,true)
  assert.deepEqual(actions,[])
  emit("done",{status:"completed"})
  await tick()
  assert.match(actions[0].text,/Question 1/)
})

test("A draft note is user input and can be sent again after an unconfirmed send",async t=>{
  const {emit,actions,ready,nodes,signals}=await setup(t,"claude",true,true)
  emit("done",{status:"completed"})
  await tick()
  const detail={text:"About w2’s question #7\nKeep the backup",run:liveRun}
  document.dispatchEvent(new CustomEvent("fern-note",{detail}))
  const receipts=[]
  detail.delivery.then(result=>receipts.push(result))
  await tick()
  assert.equal(actions[0].text,detail.text)
  emit("closed",{message:"Disconnected"})
  await tick()
  ready()
  await tick()
  assert.deepEqual(receipts,[])
  assert.equal(actions.length,1)
  const again=nodes.outbox.lastElementChild.lastElementChild.lastElementChild.children[0]
  assert.equal(again.textContent,"Send again")
  assert.equal(again.hidden,false)
  again.onclick()
  await tick()
  assert.equal(actions[1].text,detail.text)
  emit("sent",{turn:"two"})
  await tick()
  assert.deepEqual(receipts,["sent"])
  assert.ok(nodes.outbox.hidden)
  assert.equal(signals.some(event=>event.type==="fern-delivery"),false)
  assert.match(nodes.messages.textContent,/Keep the backup/)
})
