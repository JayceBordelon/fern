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
async function controller(name,live=true){
  const storage=new Map()
  globalThis.localStorage={getItem:key=>storage.get(key)??null,setItem:(key,value)=>storage.set(key,value)}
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
  if(live)connection("live")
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

test("A result lands before its worker leaves, even across roster and reply frames",async t=>{
  const {mount,events,run,frame,fire,animations}=await controller("returns");
  t.after(()=>fire("fern-follow",""));
  const row=(seq,kind)=>events["live-row"]({payload:{event:{run_id:run,agent_id:"w1",kind,seq,ok:true}}});
  const done=(seq,status)=>events["live-msg"]({payload:{run,replay:false,
    msg:{seq,kind:"done",from:"w1",to:"lead",text:"All clear",status}}});
  row(1,"agent_start");frame();
  const worker=mount.all("crew-node")[1];
  worker.find("crew-hit").focus();
  row(2,"agent_end");frame();
  assert.ok(worker.isConnected);
  done(3,"idle");frame();
  const returns=mount.all("crew-pulse").filter(n=>n.dataset.dir==="in");
  assert.equal(returns.length,1);
  const travel=returns[0].getAnimations()[0];
  assert.equal(worker.getAnimations().length,0);
  assert.match(travel.keys.at(-1).transform,/translateX\(-/);
  travel.onfinish();
  assert.ok(mount.find("crew-lead").classList.contains("is-hit"));
  assert.ok(worker.isConnected);
  const exit=worker.getAnimations()[0];
  assert.equal(exit.keys.at(-1).opacity,0);
  exit.onfinish();
  assert.equal(worker.isConnected,false);
  assert.equal(document.activeElement,mount.find("crew-hit"));
  assert.equal(mount.all("crew-node").length,1);
  row(4,"agent_start");frame();
  done(5,"stopped");frame();
  const again=mount.all("crew-node")[1];
  assert.equal(again.dataset.state,"stopped");
  animations.at(-1).onfinish();
  const finish=again.getAnimations()[0].onfinish;
  row(6,"agent_start");frame();
  assert.equal(again.getAnimations().length,0);
  finish();
  assert.equal(again.dataset.state,"working");
  assert.ok(again.isConnected);
  done(7,"idle");frame();
  const late=animations.at(-1).onfinish;
  row(8,"agent_start");frame();late();
  assert.ok(again.isConnected);
  assert.equal(again.getAnimations().length,0);
});

test("Reduced motion lights both peers once and detach clears every highlight",async t=>{
  const {mount,events,run,frame,fire,animations,connection}=await controller("peers");
  globalThis.matchMedia=()=>({matches:true});
  const timers=new Set();
  t.mock.method(globalThis,"setTimeout",fn=>{timers.add(fn);return fn;});
  t.mock.method(globalThis,"clearTimeout",fn=>timers.delete(fn));
  connection("connecting");
  for(const id of ["w1","w2"])events["live-row"]({payload:{event:{run_id:run,agent_id:id,kind:"agent_start"}}});
  connection("live");
  for(const msg of [{seq:1,to:"w2"},{seq:2,to:"lead",copy_of:1,recipient:"w2"}]){
    events["live-msg"]({payload:{run,replay:false,msg:{from:"w1",kind:"note",text:"Ready",...msg}}});
  }
  frame();
  assert.deepEqual(mount.all("is-lit").map(n=>n.dataset.id),["w1","w2"]);
  assert.equal(mount.all("crew-span").length,1);
  const {from,to,kind}=mount.find("crew-span").dataset;
  assert.deepEqual([from,to,kind],["w1","w2","note"]);
  assert.equal(animations.length,0);
  fire("fern-follow","");
  assert.equal(timers.size,0);
});

test("A resume just behind peer mail targets the new seat and cannot follow a chat switch",async t=>{
  const {mount,events,run,frame,fire,connection}=await controller("resume-peer");
  const timers=new Map();
  t.mock.method(globalThis,"setTimeout",(fn,ms)=>{timers.set(fn,ms);return fn;});
  t.mock.method(globalThis,"clearTimeout",fn=>timers.delete(fn));
  const row=(id,seq,kind)=>events["live-row"]({payload:{event:{run_id:run,agent_id:id,seq,kind}}});
  const send=seq=>events["live-msg"]({payload:{run,replay:false,
    msg:{from:"w1",to:"w2",seq,kind:"note",text:"Another check"}}});
  connection("connecting");
  row("w1",1,"agent_start");row("w2",2,"agent_end");
  connection("live");frame();
  send(3);frame();
  assert.deepEqual(mount.all("crew-node").map(n=>n.dataset.id),["lead","w1"]);
  assert.equal(mount.all("crew-pulse").length,0);
  row("w2",4,"agent_start");frame();
  for(const [fn,ms] of timers)if(ms<100){timers.delete(fn);fn();}
  assert.deepEqual(mount.all("is-lit").map(n=>n.dataset.id),["w1","w2"]);
  assert.equal(mount.find("crew-pulse").dataset.to,"w2");
  connection("connecting");row("w2",5,"agent_end");connection("live");frame();
  send(6);frame();
  fire("fern-follow","");
  assert.equal(timers.size,0);
  assert.equal(mount.all("crew-pulse").length,0);
});

test("Reduced motion uses a static return highlight and clears it on detach",async t=>{
  const {mount,events,run,frame,fire,animations}=await controller("still");
  globalThis.matchMedia=()=>({matches:true});
  const timers=new Map();
  t.mock.method(globalThis,"setTimeout",(fn,ms)=>{timers.set(fn,ms);return fn;});
  t.mock.method(globalThis,"clearTimeout",fn=>timers.delete(fn));
  const result=(seq,status)=>events["live-msg"]({payload:{run,replay:false,
    msg:{seq,kind:"done",from:"w1",to:"lead",text:"Finished",status}}});
  result(1,"stopped");frame();
  assert.equal(mount.all("is-lit").length,2);
  assert.equal(mount.all("crew-span").length,1);
  for(const fn of [...timers.keys()]){timers.delete(fn);fn();}
  assert.equal(animations.length,0);
  assert.equal(mount.all("crew-node").length,1);
  assert.equal(mount.all("crew-span").length,0);
  result(2,"idle");frame();
  assert.equal(mount.all("is-lit").length,2);
  fire("fern-follow","");
  assert.equal(timers.size,0);
  assert.equal(mount.hidden,true);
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

test("A slow replay announces only questions still open when the snapshot ends",async()=>{
  const {events,run,connection,frame,mount}=await controller("questions");
  const ask=(seq,from,text)=>events["live-msg"]({payload:{run,replay:true,
    msg:{seq,from,to:"lead",kind:"question",text}}});
  connection("connecting");
  ask(1,"w1","Already answered?");frame();
  assert.ok(mount.find("crew-ask").hidden);
  assert.equal(mount.find("crew-voice").textContent,"");
  events["live-msg"]({payload:{run,replay:true,
    msg:{seq:2,from:"w1",to:"lead",kind:"done",status:"idle",text:"Done"}}});
  ask(3,"w2","Still open?");frame();
  assert.deepEqual(mount.all("crew-node").map(n=>n.dataset.id),["lead"]);
  connection("live");frame();
  assert.deepEqual(mount.all("crew-node").map(n=>n.dataset.id),["lead","w2"]);
  assert.match(mount.find("crew-voice").textContent,/Still open/);
  mount.find("crew-ask").children.at(-1).onclick();
  const field=mount.find("crew-reply").children[0];
  field.value="Draft";
  connection("connecting");
  ask(4,"w2","Another question?");frame();
  assert.equal(document.activeElement,field);
  assert.equal(mount.all("crew-reply").length,1);
  connection("live");frame();
  assert.equal(mount.all("crew-reply").length,2);
  assert.equal(document.activeElement,field);
  assert.equal(field.value,"Draft");
});

test("A roster replay does not raise a new alert for an old failure",async()=>{
  const {events,run,connection,frame,mount}=await controller("replay",false)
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
  const {chat,run,events,fire,frame,start,mount,connection}=await controller("timers");
  const timers=new Map();
  t.mock.method(globalThis,"setTimeout",(fn,ms)=>{timers.set(fn,ms);return fn;});
  t.mock.method(globalThis,"clearTimeout",id=>timers.delete(id));
  const mail=seq=>events["live-mail"]({payload:{run,replay:false,
    msg:{seq,kind:"question",from:"w1",to:"lead",text:"Waiting"}}});
  chat("ready",{run});
  connection("live")
  events["live-mail"]({payload:{run,status:"live"}})
  mail(1);
  assert.ok([...timers.values()].includes(1000));
  chat("closed");
  assert.equal(timers.size,0);
  mail(2);
  assert.equal(timers.size,0);
  chat("ready",{run});
  assert.ok([...timers.values()].includes(1000));
  connection("connecting")
  start("a");frame();
  start("a","completed","w1");frame();
  assert.equal(mount.all("crew-node")[1].dataset.state,"starting");
  assert.ok([...timers.values()].includes(700));
  fire("fern-follow","");
  assert.equal(timers.size,0);
});

// Only the roster replays the person's reply. Either stream can finish first.
for(const first of ["mail","roster"])test("Reopening a chat with "+first+" first delivers the direct reply once",async t=>{
  const {mount,run,chat,fire,events,connection,frame}=await controller(first)
  const storage=new Map(), deliveries=[]
  globalThis.localStorage={getItem:key=>storage.get(key)??null,setItem:(key,value)=>storage.set(key,value)}
  t.after(()=>fire("fern-follow",""))
  t.mock.timers.enable({apis:["setTimeout","Date"]})
  const tick=()=>t.mock.timers.tick(1)
  document.addEventListener("fern-deliver",({detail})=>{detail.id=deliveries.push(detail.text)})
  const follow=()=>{
    fire("fern-follow","")
    chat("ready",{run})
    fire("fern-follow",run)
    tick()
  }
  const mail=msg=>events["live-mail"]({payload:{run,replay:true,msg}})
  const roster=msg=>events["live-msg"]({payload:{run,replay:true,msg}})
  const settle=()=>events["live-mail"]({payload:{run,status:"live"}})
  const question={seq:4,kind:"question",from:"w2",to:"lead",text:"Which port?"}
  const answer={seq:5,kind:"answer",re:4,from:"lead",to:"w2",by:"user",text:"Use 4400."}
  const replay=()=>{
    follow()
    const snapshots={
      mail:()=>{
        mail(question)
        mail({...question,seq:6,kind:"done",status:"idle",text:"Built"})
        settle()
      },
      roster:()=>{
        roster(question)
        roster(answer)
        connection("live")
      }
    }
    const before=deliveries.length
    snapshots[first]()
    t.mock.timers.tick(31000)
    assert.equal(deliveries.length,before,"One snapshot let mail through")
    snapshots[first==="mail"?"roster":"mail"]()
    tick()
  }
  // Reopen before the first delivery receipt. No high water mark exists yet.
  follow()
  roster(question)
  connection("live")
  mail(question)
  settle()
  frame()
  mount.find("crew-ask").children.at(-1).onclick()
  const form=mount.find("crew-reply")
  form.children[0].value=answer.text
  window.__TAURI__.core.invoke=async()=>5
  await form.onsubmit({preventDefault(){}})
  assert.deepEqual(JSON.parse(storage.get("fern.lead.v1"))[0].answered,[4])
  assert.doesNotMatch(storage.get("fern.lead.v1"),/4400|Which port/)
  replay()
  assert.equal(deliveries.length,1)
  assert.doesNotMatch(deliveries[0],/Which port|worker_send/)
  assert.match(deliveries[0],/answered question #4.*Use 4400/)
  assert.match(deliveries[0],/Built/)
  fire("fern-delivery",{id:1,result:"steered"})
  replay()
  assert.equal(deliveries.length,1)
})

test("Roster answers suppress mail before its first delivery, even after 33 other chats",async t=>{
  const {run,fire,chat,events}=await controller("many")
  const storage=new Map()
  globalThis.localStorage={getItem:key=>storage.get(key)??null,setItem:(key,value)=>storage.set(key,value)}
  t.after(()=>fire("fern-follow",""))
  t.mock.timers.enable({apis:["setTimeout","Date"]})
  const sent=[]
  document.addEventListener("fern-deliver",({detail})=>{detail.id=sent.push(detail.text)})
  const open=id=>{
    chat("ready",{run:id})
    fire("fern-follow",id)
    events["live-connection"]({payload:{run:id,status:"live"}})
    events["live-mail"]({payload:{run:id,status:"live"}})
    t.mock.timers.tick(1)
  }
  const question={seq:2,kind:"question",from:"w1",to:"lead",text:"Ready?"}
  open(run)
  events["live-msg"]({payload:{run,msg:{seq:3,kind:"answer",from:"lead",to:"w1",re:2,text:"Yes"}}})
  for(let n=1;n<=33;n++){
    const id="r"+String(n).padStart(32,"0")
    open(id)
    events["live-mail"]({payload:{run:id,msg:question}})
    t.mock.timers.tick(1)
    fire("fern-delivery",{id:n,result:"steered"})
  }
  assert.equal(sent.length,33)
  open(run)
  events["live-mail"]({payload:{run,msg:question}})
  t.mock.timers.tick(1)
  assert.equal(sent.length,33,"Forgot a previously answered question")
})

test("A reply finishing in a different chat cannot answer a matching question there",async t=>{
  const {mount,frame,run,fire,events}=await controller("late-reply")
  t.after(()=>fire("fern-follow",""))
  const ask=id=>{
    events["live-connection"]({payload:{run:id,status:"live"}})
    events["live-msg"]({payload:{run:id,msg:{seq:1,kind:"question",from:"w1",to:"lead",text:"Proceed?"}}})
    frame()
  }
  ask(run)
  mount.find("crew-ask").children.at(-1).onclick()
  const form=mount.find("crew-reply")
  form.children[0].value="Go"
  const {promise,resolve}=Promise.withResolvers()
  window.__TAURI__.core.invoke=async name=>name==="live_reply"?promise:null
  const submitting=form.onsubmit({preventDefault(){}})
  const next="r"+"b".repeat(32)
  fire("fern-follow",next)
  ask(next)
  resolve(2)
  await submitting
  frame()
  assert.equal(mount.find("crew-ask").hidden,false)
})

test("Replay never schedules a wake per row and a chat switch cancels pending credit",async t=>{
  const {run,chat,events,fire,connection}=await controller("credit")
  t.after(()=>fire("fern-follow",""))
  const timers=new Map()
  t.mock.method(globalThis,"setTimeout",(fn,ms)=>{
    timers.set(fn,ms)
    return fn
  })
  t.mock.method(globalThis,"clearTimeout",fn=>timers.delete(fn))
  const wake=()=>{
    for(const [f,ms] of timers)if(ms===0){
      timers.delete(f)
      f()
    }
  }
  chat("ready",{run})
  connection("live")
  wake()
  const mail=payload=>events["live-mail"]({payload:{run,...payload}})
  mail({replay:true,msg:{seq:1,kind:"question",from:"w1",to:"lead",text:"Waiting"}})
  assert.equal(timers.size,0)
  document.addEventListener("fern-deliver",({detail})=>{detail.id="one"})
  mail({status:"live"})
  wake()
  fire("fern-delivery",{id:"one",result:"sent"})
  fire("fern-follow","")
  fire("fern-follow",run)
  const line=document.createElement("div")
  line.className="identity-line"
  document.getElementById("messages").append(line)
  await Promise.resolve()
  assert.equal(line.find("crew-cause"),undefined)
})

for(const still of [false,true])test("A resumed worker receives one "+(still?"static highlight":"pulse")+" on its new seat",async t=>{
  const {mount,events,run,chat,frame,fire,animations}=await controller("resume-"+still)
  t.after(()=>fire("fern-follow",""))
  globalThis.matchMedia=()=>({matches:still})
  const row=(seq,kind)=>events["live-row"]({payload:{event:{run_id:run,agent_id:"w1",seq,kind}}})
  const message=msg=>events["live-msg"]({payload:{run,msg,replay:msg.kind==="done"}})
  message({seq:1,from:"w1",to:"lead",kind:"done",status:"idle",text:"Ready"})
  frame()
  assert.equal(mount.all("crew-node").length,1)
  const item={id:"send",role:"activity",text:"mcp__fern__worker_send",worker:"w1",args:[["Message","Review"]]}
  chat("item",{item:{...item,status:"inProgress"}})
  frame()
  message({seq:2,from:"lead",to:"w1",kind:"note",text:"Review"})
  frame()
  row(3,"agent_start")
  chat("item",{item:{...item,status:"completed"}})
  frame()
  const dots=mount.all(still?"crew-span":"crew-pulse")
  assert.deepEqual(dots.map(n=>[n.dataset.from,n.dataset.to,n.dataset.kind]),[["lead","w1","note"]])
  assert.deepEqual(mount.all("is-lit").map(n=>n.dataset.id),["lead","w1"])
  assert.equal(animations.length,still?0:1)
})

test("A stale send does not travel after a late start",async t=>{
  const {mount,events,run,frame,fire}=await controller("stale")
  t.after(()=>fire("fern-follow",""))
  t.mock.timers.enable({apis:["Date"]})
  events["live-msg"]({payload:{run,replay:true,msg:{seq:1,kind:"done",status:"idle",from:"w1",to:"lead"}}})
  frame()
  events["live-msg"]({payload:{run,msg:{seq:2,kind:"note",from:"lead",to:"w1",text:"Review"}}})
  frame()
  t.mock.timers.tick(2600)
  events["live-row"]({payload:{event:{run_id:run,agent_id:"w1",seq:3,kind:"agent_start"}}})
  frame()
  assert.equal(mount.all("crew-node").length,2)
  assert.equal(mount.all("crew-pulse").length,0)
})

test("Failures from the gap stay marked when the roster reconnects in either order",async()=>{
  const {events,run,connection,frame,mount}=await controller("failed-in-gap")
  const row=(id,seq,kind)=>events["live-row"]({payload:{event:{run_id:run,agent_id:id,seq,kind,ok:false}}})
  const failed=(from,seq)=>events["live-msg"]({payload:{run,replay:true,
    msg:{seq,kind:"done",from,to:"lead",status:"failed",text:"Failed"}}})
  row("w1",1,"agent_start")
  row("w2",2,"agent_start")
  frame()
  for(const dot of mount.all("crew-pulse"))dot.getAnimations()[0].onfinish()
  connection("disconnected")
  connection("connecting")
  failed("w1",3)
  row("w1",4,"agent_end")
  row("w2",5,"agent_end")
  failed("w2",6)
  connection("live")
  frame()
  assert.deepEqual(mount.all("crew-node").map(n=>n.dataset.state),["idle","failed","failed"])
  assert.equal(mount.all("crew-pulse").length,0)
  mount.find("crew-dismiss").onclick()
  connection("connecting")
  failed("w1",3)
  row("w1",4,"agent_end")
  connection("live")
  frame()
  assert.deepEqual(mount.all("crew-node").map(n=>n.dataset.id),["lead","w2"])
})

test("A relay only lights the Orchestrator after the chat confirms a turn",async t=>{
  const {run,chat,events,fire,connection,mount,frame}=await controller("relay")
  t.after(()=>fire("fern-follow",""))
  t.mock.timers.enable({apis:["setTimeout"]})
  const state=()=>{
    t.mock.timers.tick(1)
    frame()
    return mount.find("crew-lead").dataset.state
  }
  let attempts=0
  document.addEventListener("fern-deliver",({detail})=>{detail.id=++attempts})
  chat("ready",{run})
  connection("live")
  events["live-row"]({payload:{event:{run_id:run,agent_id:"w1",seq:1,kind:"agent_start"}}})
  events["live-mail"]({payload:{run,status:"live"}})
  events["live-mail"]({payload:{run,msg:{seq:2,from:"w1",to:"lead",kind:"done",text:"Ready"}}})
  assert.equal(state(),"idle")
  assert.equal(attempts,1)
  fire("fern-delivery",{id:1,result:"retry"})
  assert.equal(state(),"idle")
  assert.equal(attempts,2)
  fire("fern-delivery",{id:2,result:"sent"})
  chat("sent",{turn:"one"})
  assert.equal(state(),"working")
  chat("error")
  assert.equal(state(),"idle")
})
