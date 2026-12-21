import {test} from "node:test";
import assert from "node:assert/strict";
import {Garden} from "../ui/state.js";

function setup() {
  const garden = new Garden("run");
  let seq = 0;
  const push = (kind, data) => garden.apply({[kind]:{run_id:"run",agent_id:"w1",...data}}, 1000);
  const event = (kind, data) => push("event",{seq:++seq, ts_ms:500+seq, kind, ...data});
  push("agent", {role:"implementer", title:"Run tests", access:"full", model:"gpt-6.3-astra"});
  event("agent_start");
  return {garden, push, event};
}

test("The Garden is scoped to its run, ignores the driver and keeps real permissions",()=>{
  const {garden,push} = setup();
  push("agent", {title:"Changed"});
  assert.equal(push("agent",{agent_id:"main"}),false);
  assert.equal(push("agent",{run_id:"other",specialist:"writer"}),false);
  const [w] = garden.visible().active;
  assert.equal(w.name,"Coder"); assert.equal(w.full,true); assert.equal(w.title,"Changed");
});

test("Waiting, failure and completion leave the stage. A resume keeps its identity",()=>{
  const {garden,push,event} = setup();
  push("milestone",{done:1,total:3,label:"Compare dates"});
  push("worker_state",{state:"waiting",ts_ms:507,reason:"Checking"});
  push("worker_state",{state:"working",ts_ms:504});
  assert.equal(garden.visible().active.length,0);
  assert.equal(garden.visible().history[0].reason,"Checking");
  push("worker_state",{state:"working",ts_ms:508});
  assert.deepEqual(garden.visible().active[0].progress,[1,3]);
  event("agent_end",{ok:0,ts_ms:509});
  assert.equal(garden.visible().history[0].status,"failed");
  event("agent_start",{ts_ms:600});
  assert.equal(garden.visible().active[0].progress,null);
  assert.equal(garden.visible().history.length,0);
  event("agent_end",{ok:1,ts_ms:601});
  assert.equal(garden.visible().history[0].status,"done");
});

test("Speech replaces one bubble, expires in four seconds and never appears in history",()=>{
  const {garden, push, event} = setup();
  push("speech",{text:"First",ts_ms:800});push("speech",{text:"Next",ts_ms:900});
  assert.equal(garden.visible(4899).active[0].say,"Next");
  assert.equal(garden.visible(4900).active[0].say,"");
  push("speech",{text:"Last",ts_ms:980});event("agent_end",{ok:1});
  assert.equal(garden.visible(1000).history[0].say,"");
});

test("Replay and live overlap do not charge twice, and a resume retains its task total",()=>{
  const {garden, event} = setup();
  event("usage",{estimated_usd:0.01});
  event("usage",{estimated_usd:0.01,seq:2});
  event("agent_end",{ok:1});event("agent_start");
  event("usage",{estimated_usd:0.03});
  assert.equal(garden.visible().active[0].cost,.04);
  event("usage",{});
  assert.equal(garden.visible().active[0].cost,null);
});

test("Historical starts stay hidden until confirmed by this run’s live roster", () => {
  const {garden, event} = setup();
  const live = [{id:"w1",run:"run"}];
  assert.equal(garden.visible(1000, []).active.length,0);
  assert.equal(garden.visible(1000, [{id:"w1",run:"stale"}]).active.length,0);
  assert.equal(garden.visible(1000, live).active.length,1);
  event("agent_end",{ok:true});
  assert.equal(garden.visible(1000, live).active.length,0);
  assert.equal(garden.visible(1000, []).history.length,1);
});

test("A repeated working signal preserves the current speech and launch order", () => {
  const {garden, event, push} = setup();
  push("speech", {ts_ms:800,text:"Checking totals"});
  push("worker_state", {state:"working",ts_ms:900});
  assert.equal(garden.visible(1000).active[0].say,"Checking totals");
  event("agent_start",{agent_id:"w2",ts_ms:1000});
  event("agent_end",{ok:true,ts_ms:1001});
  event("agent_start",{ts_ms:1002});
  assert.deepEqual(garden.visible().active.map(w=>w.id),["w1","w2"]);
});

test("Only native subagents can be active outside the Fern-managed roster", () => {
  const {garden,event,push}=setup();
  event("agent_start",{agent_id:"a1"});
  push("worker_state",{state:"waiting",ts_ms:800});
  const {active,history}=garden.visible(1000,[]);
  assert.deepEqual(active.map(w=>w.id),["a1"]);
  assert.equal(history.length,0);
  assert.equal(garden.visible(1000,[],false).active.length,0);
  event("agent_end",{agent_id:"a1",ok:true});
  assert.equal(garden.visible(1100,[]).history[0].id,"a1");
});
