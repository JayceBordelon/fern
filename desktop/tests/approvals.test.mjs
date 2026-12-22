import assert from "node:assert/strict";
import {test} from "node:test";
import {setImmediate as tick} from "node:timers/promises";
import {createApprovals} from "../ui/approvals.js";

function element(tag){
  return {tag,children:[],hidden:false,className:"",value:"",
    append(...nodes){this.children.push(...nodes);},
    replaceChildren(...nodes){this.children=nodes;},
    setAttribute(name,value){this[name]=value;},
    contains(node){return node===this || this.children.some(child=>child.contains?.(node));},
    focus(){document.activeElement=this;},
    all(match){return this.children.flatMap(node=>node.tag?[...match(node)?[node]:[],...node.all(match)]:[]);},
    get textContent(){return this.children.map(node=>node.textContent??node).join("");},
    set textContent(text){this.children=text?[String(text)]:[];},
    set innerHTML(_){assert.fail("Provider text must stay text");}
  };
}

function setup(){
  globalThis.document={createElement:element,activeElement:null};
  globalThis.Option=function(label,value){return Object.assign(element("option"),{textContent:label,value});};
  const mount=element("div"), thread=element("div"), grants=element("div"), sent=[], errors=[], clock={now:0};
  const ui={mount,thread,grants,sent,errors,clock,renders:0,reply:async()=>{}};
  mount.hidden=true;
  ui.prompts=createApprovals({mount,thread,grants,now:()=>clock.now,
    changed:()=>{ui.renders++;},error:reason=>errors.push(reason),
    send:(entry,action)=>{sent.push([entry.key,action]);return ui.reply(action);}});
  ui.status=()=>mount.all(node=>node.className==="queue")[0].textContent;
  ui.buttons=()=>mount.all(node=>node.tag==="button" && !node.hidden);
  ui.labels=()=>ui.buttons().map(node=>node.textContent);
  ui.ids=()=>sent.map(([,action])=>action.request);
  // Follow the browser: a submit button submits unless its click was prevented.
  ui.press=async(label,detail=1)=>{
    const node=ui.buttons().find(button=>button.textContent===label);
    assert.ok(node,label+" in "+ui.labels());
    let prevented=false;
    node.onclick({detail,preventDefault(){prevented=true;}});
    if(node.type==="submit" && !prevented)mount.children[0].onsubmit({preventDefault(){}});
    await tick();
  };
  ui.wait=ms=>{clock.now+=ms;};
  return ui;
}

const tool=(request,batch,more)=>({key:7,type:"approval",kind:"mcp",request,batch,
  command:"computer-use",reason:"Click Save?",fields:[],...more});
const decision=(request,choice)=>[7,{type:"decide",request,allow:choice!=="deny",choice,answers:{}}];

test("One review answers identical requests, each under its own ID and in order",async()=>{
  for(const [label,choice] of [["Allow all 3 once","once"],["Decline all 3","deny"]]){
    const ui=setup(), order=[];
    ui.reply=async({request})=>{order.push("start "+request);await tick();order.push("end "+request);};
    for(const entry of [tool(11,"a"),tool(12,"b",{reason:"Click Delete?"}),tool(13,"a"),tool(14,"a")])ui.prompts.add(entry);
    assert.equal(ui.status(),"3 identical requests · 1 more waiting");
    assert.deepEqual(ui.labels(),["Decline all 3","Review one by one","Allow all 3 once"]);
    ui.wait(400);await ui.press(label);
    for(let i=0;i<8;i++)await tick();
    assert.deepEqual(ui.sent,[11,13,14].map(id=>decision(id,choice)));
    assert.deepEqual(order,["start 11","end 11","start 13","end 13","start 14","end 14"]);
    // The different request still needs its own answer.
    assert.match(ui.mount.textContent,/Click Delete/);
    assert.deepEqual(ui.labels(),["Decline","Allow once"]);
    assert.equal(ui.prompts.size,1);assert.equal(ui.renders,1);
  }
});

test("Requests that only read alike are never joined",async()=>{
  const ui=setup();
  // Rust leaves out the mark, or gives different ones, when hidden arguments differ.
  for(const entry of [tool(1),tool(2),tool(3,"x"),tool(4,"y")])ui.prompts.add(entry);
  for(const [id,rest] of [[1,"3 more waiting"],[2,"2 more waiting"],[3,"1 more waiting"],[4,""]]){
    assert.equal(ui.status(),rest);
    assert.deepEqual(ui.labels(),["Decline","Allow once"]);
    ui.wait(400);await ui.press("Allow once");
    assert.equal(ui.ids().at(-1),id);
  }
  assert.ok(ui.mount.hidden);assert.equal(ui.sent.length,4);
});

test("A large burst is split into bounded reviews",async()=>{
  const ui=setup();
  for(let id=1;id<=13;id++)ui.prompts.add(tool(id,"a"));
  assert.equal(ui.status(),"10 identical requests · 3 more waiting");
  ui.wait(400);await ui.press("Allow all 10 once");
  for(let i=0;i<12;i++)await tick();
  assert.deepEqual(ui.ids(),[1,2,3,4,5,6,7,8,9,10]);
  assert.equal(ui.status(),"3 identical requests");
});

test("A prompt that changes under the pointer or gets a double click is not answered",async()=>{
  const ui=setup();
  ui.prompts.add(tool(1,"a"));ui.prompts.add(tool(2,"a"));
  for(const label of ["Allow all 2 once","Decline all 2","Review one by one"])await ui.press(label);
  ui.wait(399);await ui.press("Allow all 2 once");
  assert.deepEqual(ui.sent,[]);
  ui.wait(1);await ui.press("Allow all 2 once",2);
  assert.deepEqual(ui.sent,[]);
  ui.prompts.add(tool(3,"b"));
  await ui.press("Allow all 2 once");
  await tick();
  // A request queued behind the review does not hold it up. The next prompt gets its own pause.
  assert.deepEqual(ui.ids(),[1,2]);
  await ui.press("Allow once");
  assert.deepEqual(ui.ids(),[1,2]);
  ui.wait(400);await ui.press("Allow once");
  assert.deepEqual(ui.ids(),[1,2,3]);
  // A prompt that opens in an empty box can be answered at once.
  ui.prompts.add(tool(4,"a"));await ui.press("Allow once");
  assert.deepEqual(ui.ids(),[1,2,3,4]);
});

test("An identical request that arrives after the answer asks again",async()=>{
  const ui=setup();
  let finish;
  ui.reply=()=>new Promise(resolve=>{finish=resolve;});
  ui.prompts.add(tool(1,"a"));await ui.press("Allow once");
  ui.prompts.add(tool(2,"a"));
  await ui.press("Allow once");
  assert.deepEqual(ui.ids(),[1]);
  finish();await tick();
  assert.equal(ui.prompts.size,1);assert.deepEqual(ui.ids(),[1]);
  ui.wait(400);await ui.press("Decline");
  assert.deepEqual(ui.sent.at(-1),decision(2,"deny"));
});

test("Reviewing one by one separates the answers and lasts until the turn ends",async()=>{
  const ui=setup();
  ui.prompts.add(tool(1,"a"));ui.prompts.add(tool(2,"a"));
  ui.wait(400);await ui.press("Review one by one");
  assert.equal(ui.status(),"1 more waiting");
  ui.wait(400);await ui.press("Allow once");
  ui.prompts.add(tool(3,"a"));
  assert.deepEqual(ui.labels(),["Decline","Allow once"]);
  ui.wait(400);await ui.press("Decline");
  assert.deepEqual(ui.sent,[decision(1,"once"),decision(2,"deny")]);
  ui.prompts.clear();assert.ok(ui.mount.hidden);
  ui.prompts.add(tool(4,"a"));ui.prompts.add(tool(5,"a"));
  assert.equal(ui.status(),"2 identical requests");
});

test("A whole-chat answer needs an offer, states its scope and is listed until the chat changes",async()=>{
  const ui=setup(), scope="Codex can run this exact command here again without asking.";
  const run=(request,more)=>({key:7,type:"approval",kind:"command",request,command:"cargo test",path:"/work",...more});
  ui.prompts.add(run(1,{note:"Codex can also save a lasting rule."}));
  assert.deepEqual(ui.labels(),["Decline","Allow once"]);
  assert.match(ui.mount.textContent,/lasting rule/);
  assert.match(ui.grants.textContent,/not allowed anything/);
  await ui.press("Allow once");
  assert.match(ui.grants.textContent,/not allowed anything/);
  ui.prompts.add(run(2,{session:scope}));
  assert.deepEqual(ui.labels(),["Decline","Allow for this chat","Allow once"]);
  // Enter in a field and the first highlighted button both mean the one-time answer.
  assert.deepEqual(ui.buttons().filter(node=>node.type==="submit").map(node=>node.textContent),["Allow once"]);
  const button=ui.buttons()[1], [text]=ui.mount.all(node=>node.id===button["aria-describedby"]);
  assert.equal(text.textContent,"Allow for this chat: "+scope);
  await ui.press("Allow for this chat");
  assert.deepEqual(ui.sent,[decision(1,"once"),decision(2,"session")]);
  ui.prompts.clear();
  assert.equal(ui.grants.textContent,"cargo test"+scope);
  ui.prompts.reset();
  assert.match(ui.grants.textContent,/not allowed anything/);
});

test("A whole-chat answer that outlives its turn is still listed",async()=>{
  const ui=setup();
  let finish;
  ui.reply=()=>new Promise(resolve=>{finish=resolve;});
  for(const id of [1,2])ui.prompts.add(tool(id,"a",{command:"cargo test",session:"Until you switch chats."}));
  ui.wait(400);await ui.press("Allow for this chat");
  ui.prompts.clear();finish();await tick();
  assert.deepEqual(ui.sent,[decision(1,"session")]);
  assert.equal(ui.grants.textContent,"cargo testUntil you switch chats.");
});

test("Access that lasts for the turn and a refusal that ends it both say so",()=>{
  const ui=setup();
  ui.prompts.add({key:7,type:"approval",kind:"permissions",request:1,command:"read /one"});
  assert.deepEqual(ui.labels(),["Decline","Allow for turn"]);
  ui.prompts.clear();
  ui.prompts.add(tool(2,"a",{stops:true}));
  assert.deepEqual(ui.labels(),["Decline and stop","Allow once"]);
  ui.prompts.add(tool(3,"a",{stops:true}));
  assert.equal(ui.labels()[0],"Decline all 2 and stop");
});

test("A failed answer keeps what is left, reports it and waits for the person",async()=>{
  const ui=setup();
  for(const id of [1,2,3])ui.prompts.add(tool(id,"a"));
  ui.reply=async({request})=>{if(request===2)throw "Codex disconnected.";};
  ui.wait(400);await ui.press("Allow all 3 once");await tick();
  assert.deepEqual(ui.ids(),[1,2]);
  assert.deepEqual(ui.errors,["Codex disconnected."]);
  assert.deepEqual(ui.labels(),["Decline all 2","Review one by one","Allow all 2 once"]);
  assert.match(ui.grants.textContent,/not allowed anything/);
  ui.reply=async()=>{};
  ui.wait(400);await ui.press("Decline all 2");await tick();
  assert.deepEqual(ui.sent.slice(2),[decision(2,"deny"),decision(3,"deny")]);
  assert.ok(ui.mount.hidden);
});

test("Leaving a chat stops its batch before the same numbers appear in the next one",async()=>{
  const ui=setup();
  let finish;
  ui.reply=()=>new Promise((resolve,reject)=>{finish={resolve,reject};});
  ui.prompts.add(tool(1,"a",{session:"scope"}));ui.prompts.add(tool(2,"a",{session:"scope"}));
  ui.wait(400);await ui.press("Allow for this chat");
  ui.prompts.reset();
  for(const id of [1,2])ui.prompts.add(tool(id,"a",{key:8}));
  finish.resolve();await tick();
  assert.deepEqual(ui.sent,[decision(1,"session")]);
  assert.equal(ui.prompts.size,2);
  assert.match(ui.grants.textContent,/not allowed anything/);
  // The new chat is not blocked by the old answer, and its key travels with each decision.
  ui.wait(400);await ui.press("Decline all 2");
  assert.equal(ui.sent.at(-1)[0],8);
  ui.prompts.clear();finish.reject("late failure");await tick();
  assert.deepEqual(ui.errors,[]);assert.equal(ui.sent.length,2);
});

test("A withdrawn request leaves the review and is never answered",async()=>{
  const ui=setup();
  let finish;
  ui.reply=()=>new Promise(resolve=>{finish=resolve;});
  for(const id of [1,2,3])ui.prompts.add(tool(id,"a"));
  ui.prompts.remove(1);ui.prompts.remove(99);
  assert.equal(ui.status(),"2 identical requests");
  await ui.press("Allow all 2 once");
  assert.deepEqual(ui.sent,[]);
  ui.wait(400);await ui.press("Allow all 2 once");
  ui.prompts.remove(3);finish();await tick();
  assert.deepEqual(ui.ids(),[2]);
  assert.ok(ui.mount.hidden);assert.equal(ui.prompts.size,0);
});

test("Questions and forms send only filled fields and survive a queued request",async()=>{
  const ui=setup();
  ui.prompts.add({key:7,type:"questions",request:1,questions:[
    {id:"color",question:"Which color?",options:[{label:"Green",description:"Like Fern"},{label:"Blue"}]},
    {id:"why",question:"Why?"}]});
  assert.deepEqual(ui.labels(),["Green","Blue","Skip","Reply"]);
  const form=ui.mount.children[0], [color,why]=ui.mount.all(node=>node.tag==="input");
  ui.buttons()[0].onclick();
  assert.equal(color.value,"Green");assert.equal(document.activeElement,color);
  ui.prompts.add({...tool(2),fields:[
    {id:"app",label:"App",type:"string",options:["Preview"],required:true},
    {id:"count",label:"Count",type:"integer",options:[],required:false}]});
  assert.equal(ui.mount.children[0],form);assert.equal(ui.status(),"1 more waiting");
  await ui.press("Reply");
  assert.equal(why.value,"");
  assert.deepEqual(ui.sent,[[7,{type:"respond",request:1,answers:{color:"Green"}}]]);
  // Focus follows to the next prompt, never onto a button that would allow it.
  assert.equal(document.activeElement,ui.mount.children[0]);
  const [app]=ui.mount.all(node=>node.tag==="select"), [count]=ui.mount.all(node=>node.tag==="input");
  assert.deepEqual(app.children.map(option=>option.value),["","Preview"]);
  assert.ok(app.required && !count.required);assert.equal(count.step,"1");
  app.value="Preview";
  ui.wait(400);await ui.press("Allow once");
  assert.deepEqual(ui.sent.at(-1),[7,{type:"decide",request:2,allow:true,choice:"once",answers:{app:"Preview"}}]);
  ui.prompts.add({key:7,type:"questions",request:3,questions:[{id:"why",question:"Why?"}]});
  ui.mount.all(node=>node.tag==="input")[0].value="typed";
  await ui.press("Skip");
  assert.deepEqual(ui.sent.at(-1),[7,{type:"respond",request:3,answers:{}}]);
});

const questions={key:7,type:"questions",claude:true,request:8,questions:[
  {id:"0",header:"Branch",question:"Which branch?",multiSelect:false,options:[{label:"Main",description:"Stable",preview:"<main>"},{label:"Next"}]},
  {id:"1",question:"What to run?",multiSelect:true,options:[{label:"Tests"},{label:"Lint"}]}
]};

test("Claude questions appear in the thread, accept one or several options and a custom answer",async()=>{
  const {prompts,thread,mount,sent}=setup();
  prompts.add(questions);
  assert.ok(mount.hidden);assert.equal(prompts.size,1);
  const [form]=thread.children;
  assert.match(thread.textContent,/BranchWhich branch\?.*MainStable<main>.*Next.*Other.*What to run\?/);
  const inputs=form.all(n=>n.tag==="input");
  assert.deepEqual(inputs.map(n=>n.type),["radio","radio","radio","text","checkbox","checkbox","checkbox","text"]);
  const submit=()=>form.onsubmit({preventDefault(){}});
  submit();assert.deepEqual(sent,[]);
  assert.equal(document.activeElement,inputs[0]);
  inputs[1].checked=true;
  inputs[4].checked=true;inputs[5].checked=true;
  inputs[7].value=" <script> ";inputs[7].oninput();
  submit();submit();await tick();
  assert.deepEqual(sent,[[7,{type:"respond",request:8,answers:{0:"Next",1:"Tests, Lint, <script>"}}]]);
  assert.equal(prompts.size,0);assert.match(thread.textContent,/Next.*Tests, Lint, <script>/);
  assert.equal(thread.all(n=>n.tag==="input").length,0);
});

test("Claude Other and Skip are explicit, withdrawn forms cannot send or overwrite a later reply",async()=>{
  const ui=setup(), {thread,prompts,sent}=ui;
  prompts.add({...questions,questions:questions.questions.slice(0,1)});
  const [form]=thread.children, [other]=form.all(n=>n.type==="text");
  other.value="release";other.oninput();
  ui.reply=async()=>{throw "offline";};
  form.onsubmit({preventDefault(){}});await tick();
  assert.deepEqual(sent[0][1].answers,{0:"release"});
  assert.deepEqual(ui.errors,["offline"]);assert.equal(prompts.size,1);
  const stale=form.onsubmit;
  prompts.remove(8);stale({preventDefault(){}});await tick();
  assert.equal(sent.length,1);assert.match(form.textContent,/Closed/);
  ui.reply=async()=>{};prompts.add(questions);
  thread.all(n=>n.tag==="button"&&n.textContent==="Skip unanswered")[0].onclick();await tick();
  assert.deepEqual(sent[1][1],{type:"respond",request:8,answers:{}});
  assert.match(thread.textContent,/Skipped/);assert.equal(prompts.size,0);
  prompts.add(questions);prompts.clear();assert.equal(prompts.size,0);
  assert.equal(thread.all(n=>n.tag==="input").length,0);
});

test("Skipping unanswered Claude questions keeps the answers already chosen",async()=>{
  const {thread,prompts,sent}=setup();
  prompts.add(questions);
  thread.all(n=>n.type==="checkbox")[1].checked=true;
  thread.all(n=>n.tag==="button"&&n.textContent==="Skip unanswered")[0].onclick();await tick();
  assert.deepEqual(sent[0][1],{type:"respond",request:8,answers:{1:"Lint"}});
  assert.match(thread.textContent,/Which branch\?Skipped.*What to run\?Lint/);
});
