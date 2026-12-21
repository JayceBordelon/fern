import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";

// Run the actual controller with an in-memory event source and renderer.
test("Reconnect and run changes invalidate old status replies and worker details", async t => {
  const listeners = {}, pending = [], followed = [];
  let frame, ui, actions, poll;
  globalThis.window = {
    matchMedia: () => ({matches:false,addEventListener(){}}),
    __TAURI__: {
      event: {listen: async (name, f) => { listeners[name] = f; }},
      core: {invoke: async (name, args) => {
        if (name === "follow") { followed.push(args.run); return; }
        assert.equal(name, "list_runs");
        return new Promise((resolve, reject) => pending.push({resolve,reject}));
      }}
    }
  };
  const signals={};
  globalThis.document = {body:{classList:{toggle(){}}},addEventListener(name,f){signals[name]=f;}};
  globalThis.requestAnimationFrame = f => {frame = f; return 1;};
  globalThis.captureGarden = (s,a) => {ui = s;actions = a;};
  t.mock.method(globalThis,"setInterval",f=>{poll = f;});
  const hook = registerHooks({
    load(url, context, next) {
      if (url === new URL("../ui/view.js",import.meta.url).href) {
        return {format:"module",shortCircuit:true,source:"export const render = globalThis.captureGarden"};
      }
      return next(url,context);
    }
  });
  t.after(() => hook.deregister());
  const status = {
    runs:[{run:"r1",status:"active"},{run:"r2",status:"active"}],
    workers:[{id:"w1",run:"r1"}]
  };
  const signal = (status,run="r1") => listeners["garden-connection"]({payload:{run,status}});
  const emit = event => listeners["garden-row"]({payload:{event}});
  const next = async () => {await tick(); if(frame){const paint=frame;frame=null;paint();}};
  const start = {agent_id:"w1",run_id:"r1",kind:"agent_start",seq:1};
  await import("../ui/app.js");
  signals["fern-scope"]({detail:{gardenOnly:true}});
  await next();
  pending.shift().resolve(status);
  await next();
  assert.deepEqual(followed,["r1"]);
  signal("connecting");
  emit(start);
  signal("live");
  pending.shift().resolve(status);
  await next();
  assert.equal(ui.active.length,1);
  void poll();
  pending.shift().reject(new Error("roster unavailable"));
  await next();
  assert.equal(ui.rosterUnknown,true);
  assert.equal(ui.active.length,1);
  actions.select("w1");
  await next();
  assert.equal(ui.selected.id,"w1");
  void poll();
  pending.shift().resolve({...status,workers:[]});
  await next();
  assert.equal(ui.active.length,0);
  assert.equal(ui.selected,null);
  signal("disconnected");
  actions.retry();
  const late = pending.shift();
  signal("connecting");
  emit(start);
  signal("live");
  pending.shift().reject(new Error("status temporarily unavailable"));
  await next();
  assert.equal(ui.active.length,0);
  late.reject(new Error("late retry"));
  await next();
  assert.equal(ui.connection,"live");
  void poll();
  pending.shift().resolve(status);
  await next();
  assert.equal(ui.active.length,1);
  void poll();
  const stale = pending.shift();
  actions.switchRun("r2");
  signal("connecting","r2");
  signal("live","r2");
  pending.shift().resolve(status);
  stale.reject(new Error("old poll"));
  emit(start);
  signal("disconnected","r1");
  await next();
  assert.equal(ui.run,"r2");
  assert.equal(ui.connection,"live");
  assert.equal(ui.active.length,0);
  assert.deepEqual(followed,["r1","r2"]);
});
