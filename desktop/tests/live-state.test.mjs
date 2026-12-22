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
  const {node,Node,animations}=fakeDom(), mount=node("tree")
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
  await import("../ui/app.js?"+name);
  fire("fern-scope",{attach:run});
  await new Promise(resolve=>setImmediate(resolve));
  const connection=status=>events["live-connection"]({payload:{run,status}});
  if(live)connection("live")
  frame();
  return {mount,chat,frame,frames,fire,events,run,connection,animations}
}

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
  roster(answer)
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
