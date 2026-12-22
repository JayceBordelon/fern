import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {test} from "node:test";
import {fakeDom} from "./fake-dom.mjs";

test("The test DOM drops focus when a form is detached and reinserted",()=>{
  const {node}=fakeDom(), body=node("crew");
  const form=document.createElement("form"), field=document.createElement("textarea");
  form.append(field);body.append(form);
  field.focus();
  body.replaceChildren(form);
  assert.notEqual(document.activeElement,field);
});

test("The test DOM provides live layer measurements and animation cleanup",()=>{
  const {node}=fakeDom(), band=node("band"), pulse=document.createElement("span");
  assert.ok(band.clientWidth>0);
  assert.equal(band.getBoundingClientRect().width,band.clientWidth);
  assert.equal(band.scrollLeft,0);
  assert.equal(band.scrollTop,0);
  band.append(pulse);
  const animation=pulse.animate([]);
  assert.deepEqual(band.getAnimations({subtree:true}),[animation]);
  animation.cancel();
  assert.deepEqual(band.getAnimations({subtree:true}),[]);
});

// Drive the controller with real chat and roster event shapes. Advance frames explicitly
// so several tool events can arrive before painting and old animations can finish late.
async function controller(name){
  const {node,Node,animations}=fakeDom(), mount=node("crew");
  const events={}, frames=[];
  globalThis.window={fernPalette:JSON.parse(readFileSync(new URL("../../cli/assets/palette.json",import.meta.url))),
    __TAURI__:{event:{listen:async(event,fn)=>{events[event]=fn;}},core:{invoke:async()=>{}}}};
  globalThis.matchMedia=()=>({matches:false,addEventListener(){}});
  globalThis.requestAnimationFrame=fn=>frames.push(fn);
  Node.prototype.getBoundingClientRect=function(){
    const seat=this.parentNode?.parentNode;
    const index=seat?.parentNode?.children.indexOf(seat)??0;
    return {left:index*50,width:20,top:400,bottom:470};
  };
  const frame=()=>{for(const f of frames.splice(0))f();};
  const fire=(type,detail)=>document.dispatchEvent(new CustomEvent(type,{detail}));
  const chat=(type,details)=>fire("fern-chat",{type,...details});
  const run="r"+"a".repeat(32);
  const start=(id,status="inProgress",worker)=>chat("item",{item:{
    role:"activity",id,text:"mcp__fern__worker_start",status,worker
  }});
  await import("../ui/app.js?"+name);
  fire("fern-scope",{attach:run});
  await new Promise(resolve=>setImmediate(resolve));
  const connection=status=>events["live-connection"]({payload:{run,status}});
  connection("live");
  frame();
  return {mount,chat,frame,frames,fire,start,events,run,connection,animations};
}

test("Streaming text leaves Reply alone and live updates keep the focused controls",async()=>{
  const {mount,events,run,chat,frame,frames}=await controller("focus");
  const mail=(seq,kind)=>events["live-msg"]({payload:{run,replay:false,
    msg:{seq,kind,from:"w1",to:"lead",text:"New message"}}});
  mail(1,"question");frame();
  const reply=mount.find("crew-ask").children.at(-1);
  reply.focus();
  chat("delta",{id:"m",text:"Partial text"});
  assert.equal(frames.length,0);
  mail(2,"note");frame();
  assert.ok(reply.isConnected);
  reply.onclick();
  const close=mount.find("crew-close"), field=mount.find("crew-reply").children[0];
  field.value="Draft";
  mail(3,"question");frame();
  assert.equal(document.activeElement,field);
  close.focus();
  mail(4,"note");frame();
  assert.equal(document.activeElement,close);
  assert.ok(close.isConnected);
  assert.equal(mount.find("crew-reply").children[0],field);
  assert.equal(field.value,"Draft");
  close.onclick();
  mount.find("crew-lead").find("crew-hit").onclick();
  const link=mount.find("crew-row-link");
  link.focus();
  mail(5,"note");frame();
  assert.equal(document.activeElement,link);
  assert.ok(link.isConnected);
});

test("A direct reply cannot skip a broadcast still in the roster stream",async t=>{
  const {mount,events,run,frame,fire}=await controller("broadcast");
  t.after(()=>fire("fern-follow",""));
  const message=msg=>events["live-msg"]({payload:{run,replay:false,msg}});
  message({seq:1,from:"w1",to:"lead",kind:"question",text:"Ready?"});frame();
  mount.find("crew-ask").children.at(-1).onclick();
  const form=mount.find("crew-reply");
  form.children[0].value="Yes";
  window.__TAURI__.core.invoke=async()=>3;
  await form.onsubmit({preventDefault(){}});
  message({seq:2,from:"lead",to:"*",recipients:["w1"],kind:"note",text:"Update"});
  message({seq:3,from:"lead",to:"w1",kind:"answer",text:"Yes",re:1});frame();
  const history=mount.find("crew-history");
  assert.match(history.textContent,/Update/);
  assert.equal(history.textContent.split("Yes").length,2);
  assert.equal(history.all("crew-msg-head").filter(head=>head.children[0].textContent==="You · Answer").length,1);
});

test("Starts completing before paint still travel to the assigned worker",async()=>{
  const {start,frame,mount,animations}=await controller("fast");
  start("a");start("a","completed","w1");frame();
  assert.equal(mount.all("crew-ghost").length,0);
  assert.equal(animations.length,1);
  assert.equal(mount.find("crew-pulse").dataset.dir,"out");
});

test("Parallel starts have separate destinations and interruptions clear both seats",async()=>{
  const {start,chat,frame,mount,animations}=await controller("parallel");
  start("a");start("b");frame();
  assert.equal(mount.all("crew-ghost").length,2);
  assert.deepEqual(animations.map(a=>a.keys.at(-1).transform),["translateX(50px) scale(.6)","translateX(100px) scale(.6)"]);
  chat("done",{status:"interrupted"});frame();
  assert.equal(mount.all("crew-ghost").length,0);
  assert.ok(mount.hidden);
});

test("A pulse in flight cannot light a worker in the next run",async()=>{
  const {start,frame,mount,animations,fire}=await controller("switch");
  start("old","completed","w1");frame();
  const land=animations[0].onfinish;
  fire("fern-follow","r"+"b".repeat(32));
  start("new","completed","w1");frame();
  assert.equal(mount.all("crew-pulse").length,1);
  land();
  assert.equal(mount.all("is-hit").length,0);
});

test("Disconnect suspends working indicators until the roster is live again",async()=>{
  const {events,run,connection,frame,mount}=await controller("offline");
  events["live-row"]({payload:{event:{run_id:run,agent_id:"w1",kind:"agent_start",seq:1}}});
  frame();
  const worker=mount.all("crew-node")[1];
  assert.equal(worker.dataset.state,"working");
  connection("disconnected");frame();
  assert.match(mount.textContent,/disconnected/i);
  assert.equal(mount.all("crew-node").length,1);
  connection("connecting");frame();
  assert.equal(mount.all("crew-node").length,1);
  connection("live");frame();
  assert.equal(mount.all("crew-node")[1].dataset.state,"working");
});

test("Dismissing a failure survives its late reply and does not mute the next attempt",async t=>{
  const {events,run,frame,mount,fire}=await controller("failure");
  t.after(()=>fire("fern-follow",""));
  const row=(seq,kind)=>events["live-row"]({payload:{event:{run_id:run,agent_id:"w1",seq,kind,ok:false}}});
  const fail=seq=>events["live-msg"]({payload:{run,replay:false,
    msg:{seq,from:"w1",to:"lead",kind:"done",text:"Failed test "+seq,status:"failed"}}});
  const stage=()=>mount.all("crew-node").map(n=>n.dataset.id);
  row(1,"agent_start");row(2,"agent_end");frame();
  const dismiss=mount.find("crew-dismiss");
  assert.ok(dismiss);
  assert.match(dismiss.getAttribute("aria-label"),/Dismiss failure for w1/);
  dismiss.focus();dismiss.onclick();
  assert.deepEqual(stage(),["lead"]);
  assert.equal(document.activeElement,mount.find("crew-hit"));
  fail(3);frame();
  assert.deepEqual(stage(),["lead"]);
  mount.find("crew-hit").onclick();
  mount.find("crew-finished").find("crew-row-link").onclick();
  assert.match(mount.find("crew-quote").textContent,/Failed test 3/);
  mount.find("crew-close").onclick();
  row(4,"agent_start");frame();
  assert.deepEqual(stage(),["lead","w1"]);
  assert.equal(mount.find("crew-dismiss"),undefined);
  fail(5);frame();
  const again=mount.find("crew-dismiss");
  assert.ok(again);
  again.focus();
  row(6,"agent_start");frame();
  assert.equal(mount.find("crew-dismiss"),undefined);
  assert.equal(document.activeElement,mount.all("crew-hit")[1]);
  assert.equal(mount.all("crew-node")[1].dataset.state,"working");
});

test("A roster replay does not raise a new alert for an old failure",async()=>{
  const {events,run,connection,frame,mount}=await controller("replay");
  connection("connecting");
  const row=event=>events["live-row"]({payload:{event:{run_id:run,agent_id:"w1",...event}}});
  row({kind:"agent_start",seq:1});frame();
  assert.equal(mount.all("crew-node").length,1);
  row({kind:"agent_end",seq:2,ok:false});
  connection("live");frame();
  assert.deepEqual(mount.all("crew-node").map(n=>n.dataset.id),["lead"]);
  mount.find("crew-hit").onclick();
  assert.match(mount.find("crew-finished").textContent,/w1.*failed/);
});

test("A disconnected lead holds mail without timers and detaching cancels pending work",async t=>{
  const {chat,run,events,fire,frame,start,mount}=await controller("timers");
  const timers=new Map();
  t.mock.method(globalThis,"setTimeout",(fn,ms)=>{timers.set(fn,ms);return fn;});
  t.mock.method(globalThis,"clearTimeout",id=>timers.delete(id));
  const mail=seq=>events["live-mail"]({payload:{run,replay:false,
    msg:{seq,kind:"question",from:"w1",to:"lead",text:"Waiting"}}});
  chat("ready",{run});
  mail(1);
  assert.ok([...timers.values()].includes(1000));
  chat("closed");
  assert.equal(timers.size,0);
  mail(2);
  assert.equal(timers.size,0);
  chat("ready",{run});
  assert.ok([...timers.values()].includes(1000));
  start("a");frame();
  start("a","completed","w1");frame();
  assert.equal(mount.all("crew-node")[1].dataset.state,"starting");
  assert.ok([...timers.values()].includes(700));
  fire("fern-follow","");
  assert.equal(timers.size,0);
});
