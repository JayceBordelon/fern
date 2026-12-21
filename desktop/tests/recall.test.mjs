import test from "node:test";
import assert from "node:assert/strict";
import {initRecall} from "../ui/recall.js";

const text="install a package", turn="Use pnpm for package installs.";
function fixture(t){
  const node=()=>({children:[],append(...children){this.children.push(...children);},replaceChildren(...children){this.children=children;}});
  const old=globalThis.document;
  globalThis.document={createElement:node};
  t.after(()=>{globalThis.document=old;});
  let run;
  t.mock.method(globalThis,"setTimeout",fn=>{run=fn;});
  const mount=node(),stats=node(),transcript=node(),requests=[];
  const data={recall:true,heading:"My saved notes:",tokens:21,items:[{text:turn,id:"1",tokens:14,why:["package manager"]}]};
  const request=async body=>{requests.push(body);return body.op==="recall"?data:{item:data.items[0]};};
  const api=initRecall({mount,stats,transcript,request,recipient:()=>"Claude"});
  const show=async()=>{api.draft(text);run();await new Promise(resolve=>setImmediate(resolve));};
  const select=()=>{const box=mount.children[0].children[2].children[0];box.checked=true;box.onchange();};
  return {api,show,mount,requests,data,transcript,select};
}
test("A match is a preview and costs no provider context without selection",async t=>{
  const {api,show,requests}=fixture(t);await show();
  assert.deepEqual(await api.prepare(text),{selected:[],tokens:0,wire:text});
  assert.equal(await api.prepare("another draft"),null);
  assert.equal(requests.length,1);
});
test("A selected note is revalidated. A forgotten note cannot leave the app",async t=>{
  const {api,show,select,data}=fixture(t);await show();select();
  data.items=[];
  await assert.rejects(api.prepare(text),/changed/);
});
test("One explicit inclusion, a receipt and one vote. Later turns skip repeated context",async t=>{
  const {api,show,select,transcript,requests,mount}=fixture(t);
  await show();select();
  const pick=await api.prepare(text);
  assert.equal(pick.wire,text+"\n\nMy saved notes:\n- "+turn);
  api.delivered(pick);
  const useful=transcript.children[0].children[1].children[2].children[0];
  await Promise.all([useful.onclick(),useful.onclick()]);
  assert.equal(requests.filter(r=>r.op==="feedback").length,1);
  assert.deepEqual(requests.filter(r=>r.op==="impact_record").map(r=>r.outcome),["used","helpful"]);
  await show();assert.ok(mount.hidden);
  api.reset();await show();assert.equal(mount.hidden,false);
});
test("A stale async reply cannot add context after reset",async t=>{
  const {api,show,mount}=fixture(t);
  const result=show();api.reset();await result;
  assert.ok(mount.hidden);
  assert.equal(await api.prepare(text),null);
});
