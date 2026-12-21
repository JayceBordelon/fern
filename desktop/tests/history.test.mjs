import test from "node:test";
import assert from "node:assert/strict";
import {initHistory} from "../ui/history.js";

function fixture(t,request){
  const old=globalThis.document;
  t.after(()=>{if(old)globalThis.document=old;else delete globalThis.document;});
  const node=()=>({children:[],append(...items){this.children.push(...items);},replaceChildren(){this.children=[];},showModal(){this.open=true;},value:""});
  const elements=new Map();
  const $=id=>{
    if(!elements.has(id))elements.set(id,node());
    return elements.get(id);
  };
  globalThis.document={getElementById:$,createElement:node};
  const api=initHistory(request);
  return {$,api,search:()=> $("history-search").onsubmit({preventDefault(){}})};
}
const settle=()=>new Promise(resolve=>setImmediate(resolve));
test("activity renders only display fields and never injects content",async t=>{
  const {$,search}=fixture(t,async()=>({items:[{seq:1,kind:"tool.started",tool:"<script>",text:"CANARY"}]}));
  search();await settle();
  const list=$("history-results");
  assert.equal(list.children.length,1);
  assert.equal(list.children[0].children[0].textContent,"tool.started · <script>");
  assert.ok(!JSON.stringify(list.children).includes("CANARY"));
});
test("workspace change discards a late query result",async t=>{
  let answer;
  const {api,$,search}=fixture(t,()=>new Promise(resolve=>{answer=resolve;}));
  search();api.reset();
  answer({items:[{kind:"other workspace"}]});await settle();
  assert.equal($("history-results").children.length,0);
  assert.equal($("history-status").textContent,"");
});
test("deletion requires explicit confirmation and cancels without a write",async t=>{
  const requests=[];
  const {$}=fixture(t,async body=>{requests.push(body);return {items:[]};});
  await $("history-delete").onclick();
  const modal=$("erase-history");
  assert.ok(modal.open);
  modal.returnValue="cancel";await modal.onclose();
  assert.deepEqual(requests,[]);
  modal.returnValue="erase";await modal.onclose();
  assert.equal(requests[0].op,"delete");
  assert.equal(requests[1].op,"search");
});
