import assert from "node:assert/strict";
import {registerHooks} from "node:module";
import {test} from "node:test";
import {setImmediate as settle} from "node:timers/promises";

// Run the composer, queue and timeline together. Only the unrelated panels and Tauri are stubs.
function element(localName){
  return {localName,children:[],dataset:{},value:"",selectedOptions:[],hidden:true,
    classList:{add(){},toggle(){},contains:()=>false},
    setAttribute(name,value){this[name]=value;},removeAttribute(name){delete this[name];},
    replaceChildren(...children){this.children=[];this.append(...children);},
    append(...children){for(const node of children){if(typeof node==="object")node.parent=this;this.children.push(node);}},
    remove(){this.parent.children=this.parent.children.filter(c=>c!==this);},
    contains(){return false;},focus(){document.activeElement=this;},querySelectorAll(){return [];},
    get lastElementChild(){return this.children.at(-1);},
    get childNodes(){return this.children;},
    get textContent(){return this.children.map(child=>child.textContent??child).join("");},
    set textContent(value){this.children=value?[value]:[];},
    addEventListener(){},requestSubmit(){void this.onsubmit({preventDefault(){}});}
  };
}
let serial=0;
async function setup(t,driver="codex",mac=true){
  const nodes={},actions=[],events={},opens=[];
  const $=id=>nodes[id]??=element("div");
  globalThis.document={body:element("body"),getElementById:$,createElement:element,
    querySelector:()=>null,addEventListener:(name,fn)=>events[name]=fn,dispatchEvent(){}};
  globalThis.matchMedia=()=>({matches:true});
  globalThis.ResizeObserver=class{observe(){}};
  globalThis.CSS={supports:()=>true};
  Object.defineProperty(globalThis,"navigator",{configurable:true,value:{platform:mac?"MacIntel":"Linux"}});
  Object.defineProperty(globalThis,"localStorage",{configurable:true,value:{
    getItem:key=>key==="fern.defaultRoute.v1"?JSON.stringify({model:"m",effort:"high"}):null,setItem(){}
  }});
  globalThis.window={__TAURI__:{event:{listen:async(name,fn)=>events[name]=fn},core:{invoke:async(name,args)=>{
    if(name==="chat_info")return {workspace:"/project",models:[{harness:driver,id:"m",name:"Fixture",efforts:["high"]}]};
    if(name==="chat_open")opens.push(args.options);
    if(name==="chat_action")actions.push(args.action);
    return {};
  }}}};
  t.mock.method(globalThis,"setInterval",()=>1);
  const stubs={
    console:"export const setupConsole=()=>{},sync=()=>{},follow=()=>{},setOptions=(node,rows,id)=>node.value=id,efforts=(m,id,k,v)=>document.getElementById(k).value=v;",
    connections:"export const initConnections=()=>{},observeConnections=()=>{};",
    history:"export const initHistory=()=>({reset(){}});",
    memory:"export const initMemory=()=>({});",
    theme:"export const initTheme=()=>{};",
    handoff:"export const createHandoffs=()=>({size:0,reset(){}});",
    recall:"export const initRecall=()=>({clear(){},draft(){},prepare(){},delivered(){},reset(){}});"
  };
  const hook=registerHooks({load(url,ctx,next){
    const source=stubs[url.match(/\/ui\/(\w+)\.js$/)?.[1]];
    return source?{format:"module",shortCircuit:true,source}:next(url,ctx);
  }});
  const field=$("message");
  field.form=$("composer");$("folder").append(element("span"));
  try{await import("../ui/chat.js?test="+(++serial));await settle();}finally{hook.deregister();}
  const emit=(type,data={})=>events["chat-event"]({payload:{key:opens.at(-1).key,type,...data}});
  const key=async(text,flags={})=>{
    field.value=text;field.oninput();
    const event={key:"Enter",...flags,preventDefault(){this.prevented=true;}};
    field.onkeydown(event);await settle();return event.prevented;
  };
  const ready=()=>emit("ready",{run:"run",thread:"thread",items:[]});
  await key("start");ready();emit("sent",{turn:"one"});await settle();
  assert.equal(actions.shift().text,"start");
  return {field,actions,emit,key,opens,ready,nodes,escape:()=>events.keydown({key:"Escape",preventDefault(){}})};
}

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
  field.value="work in progress";fail("first");
  assert.deepEqual(actions,[{type:"send",text:"start",images:[],model:"m",effort:"high"}]);
  assert.match(nodes.operation.textContent,/Retrying/);
  assert.doesNotMatch(nodes.messages.textContent,/Failed/);
  emit("sent",{turn:"two"});
  fail("Lead exit code 7.\nNo model access.");
  assert.equal(actions.length,1);
  assert.equal(nodes.messages.children.filter(n=>n.className==="user").length,1);
  assert.match(nodes.messages.lastElementChild.textContent,/exit code 7.*\nNo model access/);
  assert.equal(field.value,"start\nwork in progress");
  assert.equal(field.readOnly,false);
});

test("A dead lead reconnects once with the same thread, ignoring late events",async t=>{
  const {opens,ready,emit,actions,field,nodes}=await setup(t);
  emit("closed",{message:"Exited early."});
  assert.equal(opens.length,2);
  assert.equal(opens[1].thread,"thread");assert.equal(opens[1].run,"run");
  emit("closed",{key:opens[0].key,message:"stale"});
  ready();assert.equal(actions[0].text,"start");
  emit("sent",{turn:"again"});
  emit("closed",{message:"Lead exit code 4."});
  assert.equal(opens.length,2);assert.equal(field.value,"start");
  assert.match(nodes.messages.textContent,/exit code 4/);
});

test("A successful retry settles normally and a later prompt can retry independently",async t=>{
  const {key,actions,emit,field,nodes}=await setup(t);
  emit("done",{status:"failed"});
  emit("sent",{turn:"two"});emit("done",{status:"completed"});
  assert.equal(field.value,"");assert.doesNotMatch(nodes.messages.textContent,/Failed/);
  await key("next");
  emit("sent",{turn:"three"});emit("done",{status:"failed"});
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
