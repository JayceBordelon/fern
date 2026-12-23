import assert from "node:assert/strict";
import {test} from "node:test";

const lines=(...text)=>text.join("\n"), hint="With the lid closed, keep it on a hard surface, not in a bag.";

function page(answer){
  const target=fields=>({...fields,addEventListener(type,f){this["on"+type]=f;}});
  const [off,open,closed]=[{label:"Off"},{label:"While the lid is open"},{label:"Also with the lid closed"}];
  const nodes={preferences:target({open:true}),awake:target({options:[off,open,closed],value:"off"}),"awake-state":{textContent:""}};
  const calls=[];
  globalThis.document={getElementById:id=>nodes[id]??assert.fail(id),dispatchEvent(){}};
  globalThis.window={__TAURI__:{core:{invoke:(name,args)=>{calls.push([name,args.mode]);return answer(args.mode);}}}};
  return {select:nodes.awake,settings:nodes.preferences,line:nodes["awake-state"],open,closed,calls};
}
const load=name=>import("../ui/awake.js?"+encodeURIComponent(name));

test("Settings shows what the daemon says about sleep",async t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  for(const [name,answer,want] of [
    ["open lid",{mode:"open",lid:true,state:"Awake: 3 agents working."},
      {value:"open",label:"While the lid is open",hidden:false,text:"Awake: 3 agents working."}],
    ["closed lid",{mode:"closed",lid:true,state:"Awake, also with the lid closed: 1 agent working.",note:"Lid sleep was allowed at 14:32: battery at 20 percent."},
      {value:"closed",label:"While the lid is open",hidden:false,
        text:lines("Awake, also with the lid closed: 1 agent working.","Lid sleep was allowed at 14:32: battery at 20 percent.",hint)}],
    ["no lid",{mode:"open",lid:false,state:"Nothing is running."},{value:"open",label:"On",hidden:true,text:"Nothing is running."}],
    ["no daemon",null,{value:"off",label:"While the lid is open",hidden:undefined,text:"No daemon.",disabled:true}],
  ]){
    const it=page(async()=>answer??Promise.reject("No daemon."));
    await load(name);
    await it.settings.ontoggle();
    await new Promise(setImmediate);
    assert.deepEqual({value:it.select.value,label:it.open.label,hidden:it.closed.hidden,text:it.line.textContent,
      ...it.select.disabled&&{disabled:true}},want,name);
    // The state follows the agents only while Settings is open.
    t.mock.timers.tick(2000);
    it.settings.open=false;
    await new Promise(setImmediate);
    t.mock.timers.tick(9000);
    assert.equal(it.calls.length,2,name);
  }
});

test("A new choice wins over an answer that is still on its way",async()=>{
  const waiting=[];
  const it=page(mode=>new Promise(resolve=>waiting.push(()=>resolve({mode:mode??"open",lid:true,state:mode??"old"}))));
  await load("race");
  it.settings.ontoggle();it.settings.open=false;
  it.select.value="closed";
  const chosen=it.select.onchange();
  waiting[1]();
  await chosen;
  waiting[0]();
  await new Promise(setImmediate);
  assert.deepEqual(it.calls,[["awake",undefined],["awake","closed"]]);
  assert.equal(it.select.value,"closed");
  assert.equal(it.line.textContent,lines("closed",hint));
});
