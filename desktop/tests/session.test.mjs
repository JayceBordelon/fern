import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { setImmediate as settle } from "node:timers/promises";

test("A chat never inherits the most recent daemon run, even after detach or late packets",async t=>{
  const a="r"+"a".repeat(32), b="r"+"b".repeat(32);
  const signals={},events={},followed=[];
  let frame,ui,poll,hidden=true,read=0;
  const roster={runs:[{run:a,status:"active"},{run:b,status:"active"}],
    workers:[{id:"w1",run:a},{id:"w2",run:b}],preferred:b};
  globalThis.window={
    matchMedia:()=>({matches:false,addEventListener(){}}),
    __TAURI__:{event:{listen:async(name,fn)=>{events[name]=fn;}},
      core:{invoke:async(name,data)=>{
        if(name==="follow"){followed.push(data.run);return;}
        assert.equal(name,"list_runs");read++;return roster;
      }}}
  };
  globalThis.document={body:{classList:{toggle(name,v){if(name==="garden-hidden")hidden=v;}}},
    addEventListener(name,fn){signals[name]=fn;}};
  globalThis.requestAnimationFrame=f=>{frame=f;return 1;};
  globalThis.capture=s=>{ui=s;};
  t.mock.method(globalThis,"setInterval",fn=>{poll=fn;});
  const hook=registerHooks({load(url,ctx,next){
    if(url===new URL("../ui/view.js",import.meta.url).href)
      return {format:"module",shortCircuit:true,source:"export const render=globalThis.capture"};
    return next(url,ctx);
  }});
  t.after(()=>hook.deregister());
  const paint=async()=>{await settle();if(frame){const render=frame;frame=null;render();}};
  const follow=run=>signals["fern-follow"]({detail:run});
  const signal=(run,status)=>events["garden-connection"]({payload:{run,status}});
  const worker=(run,id,seq,kind="agent_start")=>events["garden-row"]({payload:{event:{run_id:run,agent_id:id,seq,kind}}});
  await import("../ui/app.js");
  signals["fern-scope"]({detail:{gardenOnly:false}});
  await paint();await poll();
  assert.equal(read,0);assert.ok(hidden);
  follow(a);signal(a,"connecting");worker(a,"w1",1);worker(b,"w2",2);
  await paint();assert.ok(hidden);
  signal(a,"live");await paint();
  assert.equal(hidden,false);assert.deepEqual(ui.active.map(w=>w.id),["w1"]);
  worker(a,"w1",2,"agent_end");await paint();
  assert.ok(hidden);assert.equal(ui.history.length,0);
  follow(b);signal(b,"live");worker(b,"w2",1);signal(a,"disconnected");worker(a,"w1",3);
  await paint();assert.deepEqual(ui.active.map(w=>w.id),["w2"]);
  follow(null);worker(b,"w2",3);signal(b,"live");await paint();await poll();
  assert.ok(hidden);assert.deepEqual(ui.active,[]);assert.deepEqual(followed,[a,b,""]);
});
