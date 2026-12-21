import assert from "node:assert/strict";
import {test} from "node:test";
import {Timeline,operation,duration,usageText} from "../ui/timeline.js";
import {promptKeys} from "../ui/commands.js";

function element(localName){
  return {localName,open:false,children:[],dataset:{},classList:{add(){},toggle(){}},
    replaceChildren(...items){this.children=items;},
    append(...items){this.children.push(...items);},
    setAttribute(key,value){this[key]=value;},removeAttribute(key){delete this[key];},
    get lastElementChild(){return this.children.at(-1);},
    get childNodes(){return this.children;},
    set textContent(text){this.children=text?[text]:[];},
    get textContent(){return this.children.map(n=>n.textContent??n).join("");},
    scrollIntoView(){},setSelectionRange(v){this.selectionStart=this.selectionEnd=v;},
    querySelectorAll(tag){
      const matches=[];
      for(const child of this.children){
        if(child.localName===tag)matches.push(child);
        if(child.localName)matches.push(...child.querySelectorAll(tag));
      }
      return matches;
    }
  };
}

function setup(t){
  const nodes={};
  globalThis.document={createElement:element,createElementNS:(namespaceURI,tag)=>Object.assign(element(tag),{namespaceURI}),
    getElementById:id=>nodes[id]??=element("div"),addEventListener(){}};
  globalThis.ResizeObserver=class{observe(){}};
  globalThis.matchMedia=()=>({matches:true});
  const timeline=new Timeline({formatError:()=>assert.fail("markdown failed"),restore:value=>{nodes.restored=value;}});
  t.after(()=>timeline.clear());
  timeline.state("turn");timeline.begin("test","Astra","High");
  return {timeline,nodes};
}
const tool=(id,status,text="Bash")=>({role:"activity",id,status,text});
test("Output growing before a queued scroll keeps following, but scrolling up pauses it",t=>{
  const {timeline:tl,nodes}=setup(t);
  const log=nodes.transcript;
  log.clientHeight=200;
  log.scrollHeight=560;
  Object.defineProperty(log,"scrollTop",{
    get(){return this.top;},
    set(value){this.top=Math.min(value,this.scrollHeight-this.clientHeight);}
  });
  tl.scroll();
  log.scrollHeight+=120;
  log.onscroll();
  tl.scroll();
  assert.equal(log.scrollTop,480);
  log.scrollTop=180;
  log.onscroll();
  log.scrollHeight+=150;
  tl.scroll();
  assert.equal(log.scrollTop,180);
  assert.equal(nodes.latest.hidden,false);
});
test("Tool icons follow resolved actions, survive sparse updates and never render provider markup",t=>{
  const {timeline:tl}=setup(t);
  tl.put(tool(1,"inProgress","<script>"));
  const group=tl.lastGroup, title=group.body.children[0].children[0];
  const icon=()=>title.children[0];
  const wrench=group.title.children[0].children[0].d;
  assert.equal(icon().localName,"svg");
  assert.equal(icon()["aria-hidden"],"true");
  assert.equal(icon().children[0].d,wrench);
  tl.put(tool(1,"inProgress","view_file"));
  const read=icon();
  assert.notEqual(read.children[0].d,wrench);
  tl.put({role:"activity",id:1,status:"completed"});
  assert.equal(icon(),read);
  for(const name of ["read_file","Read","mcp__workspace__read_file"]){
    assert.equal(operation({text:name}).icon,"read");
  }
  assert.equal(operation({text:"mcp__garden__worker_start"}).icon,"garden");
  assert.equal(operation({text:"Bash"}).icon,"commandExecution");
});
test("Actual phases survive tools, waiting for a decision, and plan text",t=>{
  const {timeline:tl,nodes}=setup(t);
  tl.update({type:"progress",phase:"thinking"});
  tl.put(tool(1,"inProgress"));tl.put(tool(2,"inProgress","Read"));
  assert.match(nodes.operation.textContent,/\+1/);
  tl.state("turn",true);
  assert.match(nodes.operation.textContent,/Waiting/);
  assert.match(nodes.messages.textContent,/Awaiting decision/);
  tl.state("turn");tl.put(tool(1,"completed"));
  assert.match(nodes.operation.textContent,/Reading/);
  tl.put(tool(2,"completed","Read"));
  assert.equal(nodes.operation.textContent,"Thinking…");
  tl.update({type:"progress",phase:"planning"});
  tl.put({role:"assistant",id:"x",text:"Here"},true);
  assert.equal(nodes.messages.lastElementChild["aria-label"],"Astra");
  assert.equal(nodes.operation.textContent,"Planning…");
  tl.update({type:"plan",steps:[{step:"Test",status:"inProgress"}]});
  assert.match(nodes.metrics.textContent,/0\/1 steps/);
  tl.update({type:"usage",input:11,output:0});
  tl.finish("completed");
  assert.match(nodes.messages.textContent,/↑ 11.*↓ 0/);
  assert.equal(nodes.messages.querySelectorAll("details")[0].open,false);
});
test("Tool updates stay bounded and changes are reflected in place",t=>{
  const {timeline:tl,nodes}=setup(t);
  for(let i=0;i<1000;i++){
    tl.put(tool(i,"inProgress","Tool "+i));
    tl.put(tool(i,i===999?"failed":"completed","Tool "+i));
  }
  const group=tl.lastGroup;
  assert.equal(group.total,1000);assert.equal(group.done,999);
  assert.equal(group.body.children.length,1000);
  assert.ok(group.title.textContent.length<90);
  assert.match(group.title.textContent,/\+997.*Check results/);
  assert.equal(tl.turn.groups.length,1);
  assert.equal(nodes.messages.querySelectorAll("details").length,1001);
  tl.finish("completed");assert.equal(group.node.open,true);
});
test("Calls use short action names and keep the provider's tool identifier",()=>{
  for(const [kind,text,label,detail,id=text] of [
    ["mcpToolCall","workspace · read_file","Read file","workspace"],
    ["mcpToolCall","garden · worker_start","Garden","worker start"],
    ["dynamicToolCall","Tool · check_links","check links","","check_links"],
    ["collabAgentToolCall","Agent · spawnAgent","Agent","spawnAgent","spawnAgent"],
    [null,"mcp__garden__task_list","Garden","task list"],
    [null,"mcp__workspace__read_file","Read file","workspace"],
    [null,"Read","Read file",""],[null,"view_file","Read file",""],
    [null,"Bash","Run command",""],[null,"run_command","Run command",""],
    [null,"tasks · 2 subagents","Tasks","2 subagents"]
  ]){
    const call=operation({kind,text});
    assert.deepEqual([call.label,call.detail,call.tool],[label,detail,id],text);
  }
});
test("Opening one call keeps its summary, command and group in place through sparse updates",t=>{
  const {timeline:tl}=setup(t);
  const command="printf '<b>  "+"x".repeat(96)+"</b>'\nnext";
  tl.put({...tool(1,"inProgress",command),kind:"commandExecution",target:"src"});
  tl.put(tool(2,"completed","Read"));
  const group=tl.lastGroup,[first,second]=group.body.children;
  const [summary,info]=first.children, value=info.querySelectorAll("dd")[0];
  assert.equal(first.localName,"details");assert.equal(first.className,"tool");
  assert.equal(summary.localName,"summary");assert.equal(summary.lastElementChild.className,"result");
  assert.equal(summary.lastElementChild.textContent,"Running");
  assert.match(summary["aria-label"],/^Run command, printf .*….*next, Running$/);
  assert.ok(summary.textContent.length<90);
  assert.equal(group.title.querySelectorAll("summary").length,0);
  assert.equal(summary.querySelectorAll("button").length,0);
  assert.ok(group.node.open && !first.open && !second.open);
  summary.onclick();first.open=true;
  tl.state("turn",true);assert.match(summary.textContent,/Awaiting decision/);
  assert.match(summary["aria-label"],/Awaiting decision/);
  tl.state("turn");assert.equal(summary.lastElementChild.textContent,"Running");
  tl.put({role:"activity",id:1,status:"completed",text:"",target:null,exitCode:0,durationMs:1400});
  tl.put({role:"activity",id:1,exitCode:null,durationMs:null});
  assert.equal(group.body.children[0],first);assert.equal(first.children[0],summary);
  assert.equal(first.lastElementChild.querySelectorAll("dd")[0],value);
  assert.deepEqual(info.children.map(n=>n.textContent),
    ["Command",command,"Target","src","Tool","commandExecution","Duration","1.4s","Exit code","0"]);
  assert.equal(summary.lastElementChild.textContent,"Succeeded");
  assert.match(summary["aria-label"],/, Succeeded$/);
  assert.equal(group.done,2);
  tl.finish("completed");assert.ok(group.node.open && first.open && !second.open);
});
test("Ctrl+O includes individual calls, groups and plans and interrupted calls settle in place",t=>{
  const {timeline:tl,nodes}=setup(t);
  tl.update({type:"plan",steps:[{step:"Check",status:"inProgress"}]});
  tl.put({...tool(1,"failed"),durationMs:0,exitCode:-1});
  tl.put(tool(2,"declined"));tl.put(tool(3,"inProgress","Read"));
  tl.put({id:3,role:"activity",target:"file.txt"});
  const group=tl.lastGroup,entries=nodes.messages.querySelectorAll("details");
  assert.equal(entries.length,5);
  tl.expand();assert.ok(entries.every(n=>n.open));
  tl.expand();assert.ok(entries.every(n=>!n.open));
  tl.finish("interrupted");assert.ok(entries.every(n=>!n.open));
  assert.deepEqual(group.body.children.map(n=>n.children[0].lastElementChild.textContent),
    ["Failed","Declined","Interrupted"]);
  assert.match(group.body.children[0].textContent,/Duration0 msExit code-1/);
  assert.match(group.body.children[2].textContent,/Targetfile.txt/);
  assert.equal(group.bad,3);assert.equal(tl.active.size,0);
});
test("Replay only renders display fields and skips invalid, missing or repeated metadata",t=>{
  const {timeline:tl,nodes}=setup(t);
  tl.clear();
  tl.put({...tool("private","completed","Bash"),target:"npm test",durationMs:92,
    input:"private",output:"private",arguments:"private",result:"private",reasoning:"private"});
  tl.put({...tool(2,"private","view_file"),target:{path:"private"},exitCode:"private",durationMs:-1});
  tl.put(tool(3,null,"Read"));
  const [bash,read,missing]=tl.lastGroup.body.children;
  assert.deepEqual(bash.lastElementChild.children.map(n=>n.textContent),
    ["Command","npm test","Tool","Bash","Duration","92 ms"]);
  assert.deepEqual(read.lastElementChild.children.map(n=>n.textContent),["Tool","view_file"]);
  assert.match(read.textContent,/No result reported/);
  assert.match(missing.textContent,/No result reported/);
  assert.doesNotMatch(nodes.messages.textContent,/private/);
  assert.equal(tl.active.size,0);
});
test("A partial response survives failure and reused ids on the next turn",t=>{
  const {timeline:tl,nodes}=setup(t);
  const write=text=>tl.put({role:"assistant",id:1,text},true);
  write("🌿");tl.finish("failed");
  nodes.messages.lastElementChild.lastElementChild.onclick();
  assert.equal(nodes.restored,"test");
  tl.begin("again","Opus","Low");write("next");tl.put(tool(2,"inProgress"));tl.finish("interrupted");
  assert.match(nodes.messages.textContent,/🌿.*Failed.*Opus.*next.*Stopped/);
  assert.equal(tl.active.size,0);
  tl.clear();assert.equal(nodes.messages.textContent,"");assert.ok(nodes.thinking.hidden);
});
test("Metrics are scoped to reported numbers and tool names have safe fallbacks",()=>{
  assert.equal(duration(3603000),"1h 0m 3s");assert.equal(duration(60000),"1m 0s");
  assert.equal(usageText({input:-1,output:NaN}),"");
  assert.equal(usageText({output:7}),"↓ 7");
  assert.equal(operation({text:"constructor"}).label,"constructor");
  assert.equal(operation({kind:"fileChange",text:"Edited x.rs"}).detail,"x.rs");
});
test("Command keyboard navigation supports cancellation, history, and session reset",t=>{
  const {nodes}=setup(t);
  const field=element("textarea");
  let chosen=false;
  const keys=promptKeys(field,{model:["Settings",()=>{chosen=true;}]},()=>true);
  field.oninput=keys.input;
  const key=key=>keys.keydown({key,preventDefault(){}});
  field.value="/";keys.input();assert.equal(nodes.commands.hidden,false);
  key("Escape");assert.ok(!chosen && nodes.commands.hidden);
  field.value="/mo";keys.input();key("Enter");assert.ok(chosen);
  keys.remember("prior");field.value="";field.setSelectionRange(0);
  key("ArrowUp");assert.equal(field.value,"prior");
  keys.clear();field.value="";key("ArrowUp");assert.equal(field.value,"");
});
