import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {test} from "node:test";
import {initConnections,observeConnections} from "../ui/connections.js";

const rust=readFileSync(new URL("../../cli/src/connections.rs",import.meta.url),"utf8");
const AT=Date.UTC(2026,0,2,12,0);

function element(tag){
  return {tag,children:[],dataset:{},className:"",
    append(...nodes){this.children.push(...nodes);},
    replaceChildren(...nodes){this.children=nodes;},
    setAttribute(name,value){this[name]=value;},
    all(match){return this.children.flatMap(node=>node.tag?[...match(node)?[node]:[],...node.all(match)]:[]);},
    get textContent(){return this.children.map(node=>node.textContent??node).join("");},
    set textContent(text){this.children=text?[String(text)]:[];},
    set innerHTML(_){assert.fail("Client text must stay text");}
  };
}

// The refresh stand-in records each request and leaves the answer to the test.
function setup(){
  globalThis.document={createElement:element};
  observeConnections();
  const root=element("div"), asked=[];
  initConnections(root,harness=>new Promise((resolve,reject)=>asked.push({harness,resolve,reject})));
  const find=match=>root.all(match);
  const button=name=>find(node=>node.tag==="button" && node.textContent.includes(name))[0];
  return {root,asked,button,
    press:name=>button(name).onclick(),
    status:()=>find(node=>node.role==="status")[0].textContent,
    notes:()=>find(node=>node.tag==="small").map(node=>node.textContent),
    body:index=>find(node=>node.tag==="tbody")[index].children.slice(1),
    rows(){return this.body(0).map(row=>row.children.map(cell=>cell.textContent));}
  };
}
const codex=(servers,more)=>({harness:"codex",state:"ok",complete:true,checked_ms:AT,servers,...more});

test("Opening the panel asks no client, and a check needs one press",async()=>{
  const ui=setup();
  assert.deepEqual(ui.asked,[]);
  assert.deepEqual(ui.notes(),["Not checked","Not checked","Not checked"]);
  assert.deepEqual(ui.rows(),[["Nothing reported yet."]]);
  const first=ui.press("Claude Code"), node=ui.button("Claude Code");
  await ui.press("Claude Code");
  assert.deepEqual(ui.asked.map(request=>request.harness),["claude"]);
  assert.equal(ui.notes()[1],"Checking…");
  // The button keeps its place and its focus while the check runs.
  assert.equal(node["aria-disabled"],"true");
  assert.equal(node.disabled,undefined);
  assert.equal(ui.button("Antigravity")["aria-disabled"],"false");
  ui.asked[0].resolve({servers:[]});
  await first;
  assert.equal(ui.button("Claude Code"),node);
  assert.equal(node.textContent,"Check Claude Code again");
  assert.equal(node["aria-disabled"],"false");
  assert.equal(ui.status(),"Claude Code lists 0 servers.");
  assert.deepEqual(ui.rows(),[["No servers in the clients that answered."]]);
});

test("Clients are compared by exact name and only display fields are shown",async()=>{
  const ui=setup();
  observeConnections(codex([
    {name:"linear",status:"auth",tools:[]},
    {name:"fern",status:"connected",tools:["say"]},
    {name:"GitHub",status:"connected",tools:["CANARY"]},
    {name:"github",status:"connected",tools:["CANARY","CANARY"]},
    {name:"slow",status:"configured",tools:[]},
  ]));
  const check=ui.press("Claude Code");
  ui.asked[0].resolve({harness:"claude",state:"ok",complete:false,checked_ms:AT,error:"CANARY",servers:[
    {name:"github",status:"approval",url:"CANARY",command:"CANARY"},
    {name:"<b>notes</b>",status:"connected",env:{TOKEN:"CANARY"}},
    {name:"odd",status:"constructor"},{name:{CANARY:1},status:"connected"},
  ]});
  await check;
  const same=(a,b)=>assert.deepEqual([...a].sort(),[...b].sort());
  same(ui.rows(),[
    ["<b>notes</b>","Not set up","Connected","Not checked"],
    ["github","Connected · 2 tools","Approval needed","Not checked"],
    ["GitHub","Connected · 1 tool","Not listed","Not checked"],
    ["linear","Sign-in needed","Not listed","Not checked"],
    ["odd","Not set up","Unknown","Not checked"],
    ["slow","No tools reported","Not listed","Not checked"],
  ]);
  assert.match(ui.notes()[0],/^As of [^,]+$/);
  assert.match(ui.notes()[1],/^As of .+, some not shown$/);
  assert.equal(ui.status(),"Claude Code lists 3 servers. 1 needs you. See Set up access.");
  assert.ok(!ui.root.textContent.includes("CANARY"));
  const approval=ui.root.all(node=>node.textContent==="Approval needed")[0];
  assert.equal(approval.dataset.tone,"act");
});

test("A failed check never repeats the reason and replaces the old answer",async()=>{
  const ui=setup();
  const answer=async(settle,name="Antigravity")=>{
    const check=ui.press(name);
    settle(ui.asked.at(-1));
    await check;
  };
  await answer(request=>request.resolve({state:"ok",complete:true,servers:[{name:"files",status:"configured"}]}));
  assert.deepEqual(ui.rows(),[["files","Not checked","Not checked","On, not tested"]]);
  for(const [settle,note,text] of [
    [request=>request.reject(new Error("CANARY")),"No answer","Could not check Antigravity. Open Antigravity in this workspace to see why."],
    [request=>request.resolve(null),"No answer","Could not check Antigravity. Open Antigravity in this workspace to see why."],
    [request=>request.resolve({state:"CANARY",servers:[]}),"No answer","Could not check Antigravity. Open Antigravity in this workspace to see why."],
    [request=>request.resolve({state:"failed",servers:[],error:"CANARY"}),"No answer","Could not check Antigravity. Open Antigravity in this workspace to see why."],
    [request=>request.resolve({state:"config",servers:[],error:"CANARY"}),"Bad settings file","Antigravity could not read its settings file ~/.gemini/config/mcp_config.json. Fix or remove it, then check again."],
    [request=>request.resolve({state:"workspace",servers:[]}),"No workspace","Choose a workspace, then check again."],
    [request=>request.resolve({state:"timeout",servers:[]}),"No answer in time","Antigravity did not answer in time. Try again."],
    [request=>request.resolve({state:"missing",servers:[]}),"Not installed","Antigravity was not found. Install it, then check again."],
  ]){
    await answer(settle);
    assert.equal(ui.notes()[2],note);
    assert.equal(ui.status(),text);
    assert.deepEqual(ui.rows(),[["Nothing reported yet."]]);
    assert.ok(!ui.root.textContent.includes("CANARY"));
  }
  await answer(request=>request.resolve({state:"failed",servers:[]}),"Claude Code");
  assert.equal(ui.status(),"Could not check Claude Code. Open Claude Code in this workspace to see why.");
  await answer(request=>request.resolve({state:"failed",servers:[]}),"Codex");
  assert.equal(ui.status(),"Could not check Codex. Open Codex in this workspace to see why.");
  await answer(request=>request.resolve({state:"ok",complete:true,servers:[{name:"files",status:"configured"}]}));
  assert.equal(ui.status(),"Antigravity lists 1 server.");
  assert.deepEqual(ui.rows(),[["files","Not checked","Not checked","On, not tested"]]);
  assert.deepEqual(ui.notes().slice(0,2),["No answer","No answer"]);
  observeConnections(codex([{name:"files",status:"connected"}]));
  assert.deepEqual(ui.rows(),[["files","Connected","Not checked","On, not tested"]]);
  observeConnections(codex([],{state:"failed",complete:false}));
  assert.equal(ui.notes()[0],"No answer");
});

test("A new chat or workspace drops every answer, including one still on its way",async()=>{
  const ui=setup();
  observeConnections(codex([{name:"before",status:"connected"}]));
  const late=ui.press("Claude Code");
  observeConnections();
  assert.deepEqual(ui.rows(),[["Nothing reported yet."]]);
  assert.equal(ui.status(),"");
  assert.equal(ui.notes()[1],"Not checked");
  const next=ui.press("Claude Code");
  assert.equal(ui.asked.length,2);
  ui.asked[0].resolve({state:"ok",servers:[{name:"before",status:"connected"}]});
  await late;
  assert.equal(ui.notes()[1],"Checking…");
  ui.asked[1].resolve({state:"ok",servers:[{name:"after",status:"connected"}],workspace:"ws-2"});
  await next;
  assert.deepEqual(ui.rows().map(row=>row[0]),["after"]);
  // Two folders can hold different servers under one name.
  const other=ui.press("Antigravity");
  ui.asked[2].resolve({state:"ok",servers:[{name:"third",status:"disabled"}],workspace:"ws-3"});
  await other;
  assert.deepEqual(ui.rows(),[["third","Not checked","Not checked","Off"]]);
  observeConnections({harness:"other",servers:[{name:"stranger",status:"connected"}]});
  assert.deepEqual(ui.rows().map(row=>row[0]),["third"]);
});

test("Worker access and status labels follow the Rust module",()=>{
  const ui=setup();
  const table=[...rust.matchAll(/^ {4}\("(\w+)", (true|false), (true|false)\),$/gm)];
  assert.deepEqual(table.map(([,name])=>name),["codex","claude","agy"]);
  const [standard,full]=ui.body(1).map(row=>row.children.slice(1).map(cell=>cell.textContent));
  table.forEach(([,name,plain,elevated],i)=>{
    assert.equal(standard[i]==="Fern tools only",plain==="false",name);
    assert.equal(full[i]==="Fern tools only",elevated==="false",name);
  });
  assert.match(full[1],/without prompts/);
  const [,documented]=/- `status` is ([\s\S]+?) or `unknown`/.exec(rust);
  const known=[...documented.matchAll(/`(\w+)`/g)].map(([,status])=>status);
  assert.equal(known.length,8);
  observeConnections({harness:"agy",servers:known.map(status=>({name:status,status}))});
  assert.equal(ui.rows().length,known.length);
  for(const [name,,,label] of ui.rows())assert.notEqual(label,"Unknown",name);
});

test("The stylesheet takes every color from the palette and styles each tone",()=>{
  const css=readFileSync(new URL("../ui/connections.css",import.meta.url),"utf8").replace(/\/\*[^]*?\*\//g,"");
  const {tones,desktop}=JSON.parse(readFileSync(new URL("../../cli/assets/palette.json",import.meta.url)));
  const known=[...Object.keys(tones),...Object.keys(desktop.colors),"mono","dot","edge"];
  for(const [,name] of css.matchAll(/var\(--([\w-]+)/g))assert.ok(known.includes(name),name);
  for(const [,body] of css.matchAll(/\{([^}]*)\}/g))assert.doesNotMatch(body,/#[\da-f]{3}|rgb|hsl/i);
  const ui=setup();
  observeConnections(codex(["connected","auth","failed"].map(status=>({name:status,status}))));
  for(const {dataset} of ui.root.all(node=>node.dataset.tone))assert.ok(css.includes("[data-tone="+dataset.tone+"]"));
});

test("Every client has its own check and setup steps",()=>{
  const ui=setup();
  for(const name of ["Codex","Claude Code","Antigravity"])void ui.press(name);
  assert.deepEqual(ui.asked.map(({harness})=>harness),["codex","claude","agy"]);
  const commands=ui.root.all(node=>node.tag==="code").map(node=>node.textContent);
  assert.deepEqual(commands,["codex mcp add","codex mcp login","claude mcp add","/mcp","agy mcp add","/mcp"]);
  assert.ok(!ui.root.textContent.includes("`"));
  assert.match(ui.root.textContent,/never copies access/);
});

test("An Intel client on Apple silicon is named until the next check",async()=>{
  const ui=setup(), check=ui.press("Codex");
  ui.asked[0].resolve(codex([],{rosetta:true}));
  await check;
  assert.match(ui.status(),/This Codex is built for Intel, .* Install its Apple silicon version\./);
  assert.match(ui.notes()[0],/Intel version$/);
  // A chat reports servers without looking at the program.
  observeConnections(codex([]));
  assert.match(ui.notes()[0],/Intel version$/);
  const again=ui.press("Codex");
  ui.asked[1].resolve(codex([],{rosetta:false}));
  await again;
  assert.doesNotMatch(ui.notes()[0]+ui.status(),/Intel/);
});
