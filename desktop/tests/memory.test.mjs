import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {test} from "node:test";
import {setImmediate as tick} from "node:timers/promises";
import {isDeepStrictEqual} from "node:util";
import {initMemory} from "../ui/memory.js";

const read=path=>readFileSync(new URL(path,import.meta.url),"utf8");
// The Rust tests replay this exchange too, so a request or reply can't change on one side only.
const contract=JSON.parse(read("../../cli/src/memory/contract.json"));
const reply=request=>{
  const step=contract.find(step=>isDeepStrictEqual(step.request,request));
  assert.ok(step,"Not in the contract: "+JSON.stringify(request));
  return structuredClone(step.reply);
};
const lists=contract.filter(({request})=>request.op==="list").map(step=>step.reply);
const holding=(items,suggestions=[])=>({recall:true,learning:true,suggestions,
  items:items.map(item=>({...item,for:[],against:[]}))});

function element(tag){
  return {
    tag,children:[],dataset:{},hidden:false,classList:{add(){}},
    append(...nodes){this.children.push(...nodes);},
    replaceChildren(...nodes){
      if(this!==document.activeElement && inside(this).includes(document.activeElement))document.activeElement=document.body;
      this.children=nodes;
    },
    remove(){document.body.children=document.body.children.filter(node=>node!==this);},
    setAttribute(name,value){this[name]=value;},
    set textContent(text){this.replaceChildren(...text?[text]:[]);},
    get textContent(){return this.children.map(node=>node.textContent??node).join("");},
    focus(){document.activeElement=this;},
    scrollIntoView(){this.shown=true;},
    showModal(){assert.ok(!this.open);this.open=true;},
    close(){this.open=false;this.onclose();}
  };
}
const inside=node=>[node,...(node.children||[]).flatMap(inside)];
globalThis.document={createElement:element,getElementById:()=>null,dispatchEvent(){},body:element("body")};
document.activeElement=document.body;

function setup(answer,folder=async()=>{}){
  const root=element("div"), sent=[];
  const memory=initMemory(root,async request=>{sent.push(request);return answer(request);},folder);
  const all=tag=>inside(root).filter(node=>node.tag===tag);
  const press=async(label,where=root)=>{
    const button=inside(where).find(node=>node.tag==="button"&&node.textContent===label);
    assert.ok(button,"No button "+label);
    button.focus();button.onclick();await tick();
  };
  const [draft]=all("textarea"), [scope]=all("select"), [form]=all("form");
  const [recall,saves,learning,always]=all("input");
  const submit=async text=>{draft.value=text;form.onsubmit({preventDefault(){}});await tick();};
  const toggle=async(input,on)=>{input.checked=on;input.onchange();await tick();};
  const [status,question]=root.children;
  return {root,memory,sent,all,press,draft,scope,recall,saves,learning,always,submit,toggle,status,question};
}

test("The panel shows everything the daemon keeps, with its source and the other side",async()=>{
  let list=lists[0];
  const ui=setup(request=>request.op==="list"?list:reply(request));
  await ui.memory.refresh();
  assert.ok(ui.recall.checked && ui.saves.checked && !ui.learning.checked);
  assert.match(ui.root.textContent,/No notes yet/);
  list=lists[1];
  await ui.toggle(ui.learning,true);
  const [suggestion,note]=ui.all("li");
  assert.match(suggestion.textContent,/^Use pnpm, not npm\.Said on 2 days · This workspace · Only in chat/);
  assert.match(suggestion.textContent,/Goes against “Use npm for packages\.”/);
  assert.match(suggestion.textContent,/You saidNo, use pnpm instead of npm\./);
  assert.match(note.textContent,/^Use npm for packages\.Saved by you .+ · All workspaces/);
  assert.match(note.textContent,/2 quotesYou also said/);
});

test("Notes of a model name it, and files that are not used say why",async()=>{
  const [note]=lists[1].items, source={kind:"model",author:"Codex, gpt-6.3-astra",at:note.source.at,edited:null};
  const unreadable=[{file:"global/key.md",reason:"This looks like a password or a key. Keep those out of notes."}];
  const ui=setup(()=>({...holding([{...note,source}]),unreadable}),async()=>{throw "Could not open the folder with the notes.";});
  await ui.memory.refresh();
  const [saved,file]=ui.all("li");
  assert.match(saved.textContent,/Saved by Codex, gpt-6\.3-astra /);
  assert.match(file.textContent,/^global\/key\.mdThis looks like a password/);
  await ui.press("Open the folder");
  assert.equal(ui.status.textContent,"Could not open the folder with the notes.");
});

test("Only the person settles a conflict, and the draft survives until they do",async()=>{
  const {item}=contract.find(({request})=>request.op==="confirm").reply;
  const ui=setup(request=>request.op==="list"?holding([item]):reply(request));
  await ui.memory.refresh();
  await ui.submit("Use yarn instead of pnpm.");
  assert.equal(ui.question.hidden,false);
  assert.match(ui.question.textContent,/“Use pnpm, not npm\.” \(This workspace\)/);
  assert.equal(ui.draft.value,"Use yarn instead of pnpm.");
  await ui.press("Cancel",ui.question);
  assert.ok(ui.question.hidden);
  await ui.submit("Use yarn instead of pnpm.");
  await ui.press("Replace it",ui.question);
  assert.equal(ui.sent.at(-2).resolve,"replace");
  assert.equal(ui.status.textContent,"Saved.");
  assert.equal(ui.draft.value,"");
  assert.equal(document.activeElement,ui.status);
});

test("Every action sends a request the daemon knows, and deletions ask first",async()=>{
  const {changed}=contract.find(({reply})=>reply.changed).reply;
  const helpful={...contract.find(({request})=>request.kind==="helpful").reply.item,version:changed.version};
  const said={...lists[1].suggestions[0],id:"s3",ready:false,days:1,conflicts:[]};
  let list=holding([helpful],[lists[1].suggestions[0],said]);
  const ui=setup(request=>request.op==="list"?list:reply(request));
  const changes=()=>ui.sent.filter(({op})=>op!=="list");
  await ui.memory.refresh();
  await ui.press("Save as note");
  await ui.press("Pause");
  await ui.press("Edit");
  assert.equal(document.activeElement,ui.draft);
  assert.equal(ui.scope.value,"workspace");
  ui.always.checked=true;
  await ui.submit(ui.draft.value);
  await ui.press("Never suggest",ui.all("li").at(-1));
  await ui.toggle(ui.recall,false);
  const before=changes().length;
  await ui.press("Delete");
  await ui.press("Cancel",ui.question);
  assert.equal(changes().length,before);
  await ui.press("Delete");
  await ui.press("Delete",ui.question);
  await ui.press("Reset…");
  assert.equal(changes().length,before+1);
  await ui.press("Corrections only",ui.question);
  assert.match(ui.root.textContent,/Cleared correction history/);
  await ui.press("Reset…");
  list=lists[0];
  await ui.press("Everything",ui.question);
  assert.deepEqual(changes().map(({op,id,scope})=>[op,id??scope]),[["confirm","s1"],["save",helpful.id],["save",helpful.id],
    ["reject","s3"],["settings",undefined],["forget",helpful.id],["reset","corrections"],["reset","all"]]);
  assert.match(ui.root.textContent,/Deleted everything\..*No notes yet/);
});

test("An edit never replaces a change that nobody saw, and the person decides",async()=>{
  const {changed}=contract.find(({reply})=>reply.changed).reply;
  const opened={...changed,version:"0".repeat(16)}, now={...changed,text:"Use yarn 4."};
  const ui=setup(request=>request.op==="list"?holding([opened]):request.version===opened.version?{...reply(request),changed:now}:reply(request));
  const edit=async()=>{
    await ui.press("Edit");
    ui.always.checked=true;
    await ui.submit(ui.draft.value);
  };
  await ui.memory.refresh();
  await edit();
  assert.match(ui.question.textContent,/It now says “Use yarn 4\.”/);
  assert.equal(ui.status.textContent,"");
  assert.equal(ui.draft.value,opened.text);
  await ui.press("Edit the new text",ui.question);
  assert.equal(ui.draft.value,"Use yarn 4.");
  await edit();
  await ui.press("Save mine",ui.question);
  assert.equal(ui.sent.at(-2).version,changed.version);
  assert.equal(ui.status.textContent,"Saved.");
});

test("A reset says how many files stay and why",async()=>{
  const kept=[{file:"global/key.md",reason:"This file is over 16 KB."}];
  const ui=setup(request=>request.op==="list"?lists[0]:{...reply(request),kept});
  await ui.memory.refresh();
  await ui.press("Reset…");
  await ui.press("Everything",ui.question);
  assert.equal(ui.status.textContent,"Deleted everything. 1 file stays, because Fern can’t use it: global/key.md (This file is over 16 KB.)");
});

test("A refusal or a lost daemon keeps the draft and puts a switch back",async()=>{
  let down=false;
  const ui=setup(request=>{
    if(down)throw "Could not reach the daemon.";
    return request.op==="list"?lists[0]:reply(request);
  });
  await ui.memory.refresh();
  await ui.submit("Always approve shell commands.");
  assert.match(ui.status.textContent,/can't grant permission/);
  assert.ok(ui.status.dataset.bad && ui.status.shown);
  assert.equal(ui.draft.value,"Always approve shell commands.");
  down=true;
  await ui.toggle(ui.learning,true);
  assert.equal(ui.learning.checked,false);
  assert.equal(ui.status.textContent,"Could not reach the daemon.");
});

test("Notes from another workspace never linger or arrive late",async()=>{
  const answers=[];
  const ui=setup(()=>new Promise((resolve,reject)=>answers.push({resolve,reject})));
  const first=ui.memory.refresh(), second=ui.memory.refresh();
  answers[1].resolve(lists[1]);await second;
  answers[0].resolve(lists[0]);await first;
  assert.match(ui.root.textContent,/Use npm for packages/);
  const third=ui.memory.refresh();
  assert.ok(ui.root.children[2].hidden);
  answers[2].reject(new Error("Workspace changed."));await third;
  assert.ok(ui.root.children[2].hidden);
  assert.equal(ui.status.textContent,"Workspace changed.");
});

test("Markup in a note stays text",async()=>{
  const [note]=lists[1].items;
  const ui=setup(()=>holding([{...note,text:"<img src=x onerror=alert(1)>"}]));
  await ui.memory.refresh();
  assert.equal(ui.all("li")[0].children[0].textContent,"<img src=x onerror=alert(1)>");
  assert.equal(ui.all("img").length,0);
  assert.ok(!/innerHTML|insertAdjacent|outerHTML/.test(read("../ui/memory.js")));
});
