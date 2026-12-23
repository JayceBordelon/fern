import assert from "node:assert/strict";
import {test} from "node:test";
import {Timeline,operation,duration,usageText} from "../ui/timeline.js";
import {promptKeys} from "../ui/commands.js";

function element(localName){
  return {localName,open:false,children:[],dataset:{},classList:{add(){},toggle(){}},
    replaceChildren(...items){this.children=items;},
    append(...items){this.children.push(...items);},
    insertBefore(node,next){this.children.splice(next?this.children.indexOf(next):this.children.length,0,node);},
    setAttribute(key,value){this[key]=value;},removeAttribute(key){delete this[key];},
    get lastElementChild(){return this.children.at(-1);},
    get childNodes(){return this.children;},
    set textContent(text){this.children=text?[text]:[];},
    get textContent(){return this.children.map(n=>n.textContent??n).join("");},
    addEventListener(type,act){this["on"+type]=act;},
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
    getElementById:id=>nodes[id]??=element("div"),addEventListener(){},dispatchEvent(event){nodes.event=event;}};
  globalThis.ResizeObserver=class{observe(){}};
  globalThis.matchMedia=()=>({matches:true});
  globalThis.cancelAnimationFrame=()=>{};
  globalThis.getSelection=()=>({isCollapsed:true});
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
  log.onwheel({deltaX:0,deltaY:-300});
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
  assert.equal(operation({text:"mcp__fern__worker_start"}).icon,"fern");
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
test("Compaction before the first turn is named and explained, then clears",t=>{
  const {timeline:tl,nodes}=setup(t);
  tl.finish("completed");tl.state("");tl.state("turn");
  assert.equal(nodes.operation.textContent,"Working…");
  tl.update({type:"progress",phase:"compacting"});
  assert.equal(nodes.operation.textContent,"Compacting context…");
  assert.equal(nodes.metrics.textContent,"This can take a minute or two.");
  tl.state("stop");
  assert.equal(nodes.operation.textContent,"Stopping…");
  assert.equal(nodes.metrics.textContent,"");
  // Stop waits for the summary, because the next message would need it again.
  tl.state("stop",false,"Claude Code",true);
  assert.equal(nodes.operation.textContent,"Stopping once the context is compacted…");
  assert.match(nodes.metrics.textContent,/Stop again to interrupt now/);
  assert.equal(nodes.escape.hidden,false);
  tl.state("");tl.state("turn");
  assert.equal(nodes.operation.textContent,"Working…");
  tl.begin("test","Astra","High");
  tl.update({type:"progress",phase:"compacting"});
  assert.match(nodes.metrics.textContent,/minute or two/);
  tl.update({type:"progress",phase:""});
  assert.equal(nodes.operation.textContent,"Working…");
  assert.equal(nodes.metrics.textContent,"");
});
test("A retry says why, before and during the turn, and the reason leaves with it",t=>{
  const {timeline:tl,nodes}=setup(t);
  tl.finish("completed");tl.state("");tl.state("turn");
  for(const begin of [false,true]){
    if(begin)tl.begin("test","Opus","High");
    tl.update({type:"progress",phase:"retrying",detail:"Claude is overloaded. Attempt 1 of 10."});
    assert.equal(nodes.operation.textContent,"Retrying…");
    assert.equal(nodes.metrics.textContent,"Claude is overloaded. Attempt 1 of 10.");
    tl.update({type:"progress",phase:"retrying",detail:"Claude is overloaded. Attempt 2 of 10."});
    assert.match(nodes.metrics.textContent,/Attempt 2/);
    tl.update({type:"progress",phase:"thinking"});
    assert.equal(nodes.metrics.textContent,"");
  }
});
test("Silence is named after a while, except while a tool runs or the person decides",t=>{
  const {timeline:tl,nodes}=setup(t);
  t.mock.timers.enable({apis:["Date"]});
  tl.finish("completed");tl.state("");tl.state("turn",false,"Claude Code");
  tl.begin("test","Opus","High");
  tl.update({type:"quiet",seconds:60});
  assert.match(nodes.metrics.textContent,/No update from Claude Code for 1m/);
  tl.state("turn",true,"Claude Code");
  assert.doesNotMatch(nodes.metrics.textContent,/No update/);
  tl.state("turn",false,"Claude Code");
  tl.put({role:"activity",id:"a",kind:"commandExecution",text:"sleep",status:"inProgress"});
  assert.doesNotMatch(nodes.metrics.textContent,/No update/);
  tl.put({role:"activity",id:"a",kind:"commandExecution",text:"sleep",status:"completed"});
  assert.match(nodes.metrics.textContent,/No update/);
  tl.update({type:"quiet",seconds:0});
  assert.equal(nodes.metrics.textContent,"");
});
test("A long lead turn shows each step as it arrives, and a finished response stops thinking",t=>{
  const {timeline:tl,nodes}=setup(t);
  // The events the Claude decoder emits for the long fixture turn, in order.
  tl.update({type:"progress",phase:"thinking"});
  assert.equal(nodes.operation.textContent,"Thinking…");
  tl.update({type:"progress",phase:"writing"});
  tl.put({role:"assistant",id:"t/text-0",text:"Starting a worker."},true);
  assert.match(nodes.messages.textContent,/Starting a worker\./);
  tl.put({role:"activity",id:"t/tool-0",text:"mcp__fern__worker_start",status:"inProgress",target:"Check links"});
  assert.match(nodes.messages.textContent,/Fern.*worker start · Check links/);
  assert.equal(nodes.operation.textContent,"Fern · worker start…");
  tl.put({role:"activity",id:"t/tool-0",text:"mcp__fern__worker_start",status:"completed",worker:"w1"});
  tl.update({type:"progress",phase:""});
  // The turn waits on its worker now. It is working, and says so.
  assert.equal(nodes.operation.textContent,"Working…");
  assert.equal(nodes.thinking.hidden,false);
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
    ["mcpToolCall","fern · worker_start","Fern","worker start"],
    ["dynamicToolCall","Tool · check_links","check links","","check_links"],
    ["collabAgentToolCall","Agent · spawnAgent","Agent","spawnAgent","spawnAgent"],
    [null,"mcp__fern__task_list","Fern","task list"],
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
const texts=info=>info.children.filter(node=>!node.hidden).map(node=>node.textContent);
test("A web search previews its first query and lists the rest with filters and sources",t=>{
  const {timeline:tl,nodes}=setup(t);
  const search={role:"activity",id:1,kind:"webSearch",text:"Web search"};
  tl.put({...search,status:"inProgress"});
  const [summary,info]=tl.lastGroup.body.children[0].children;
  assert.equal(summary["aria-label"],"Search web, Running");
  const queries="rust async traits\nrust dyn async\nasync fn in trait";
  tl.put({...search,status:"completed",target:"rust async traits",more:2,report:"12 results",durationMs:2400,
    args:[["Queries",queries],["Allowed domains","docs.rs, rust-lang.org"]],
    sources:[{title:"Async <b>book</b>",url:"https://rust-lang.github.io/async-book/"},{title:"Offline notes",url:null}]});
  assert.equal(summary["aria-label"],"Search web, rust async traits +2, Succeeded");
  assert.equal(tl.lastGroup.caption.textContent,"Searched the web for “rust async traits” +2");
  tl.lastGroup.node.open=false;
  tl.lastGroup.title.onclick();
  assert.ok(tl.lastGroup.body.children[0].open);
  assert.deepEqual(texts(info),["Queries",queries,"Allowed domains","docs.rs, rust-lang.org","Result","12 results",
    "Sources","Async <b>book</b> rust-lang.github.ioOffline notes","Tool","webSearch","Duration","2.4s"]);
  const [link,...others]=info.querySelectorAll("button");
  assert.equal(others.length,0);assert.equal(info.querySelectorAll("b").length,0);
  link.onclick();
  assert.equal(nodes.event.type,"fern-link");
  assert.equal(nodes.event.detail.href,"https://rust-lang.github.io/async-book/");
  tl.put({...search,status:"completed",sources:[{title:"Async <b>book</b>",url:"https://rust-lang.github.io/async-book/"},{title:"Offline notes"}]});
  assert.equal(info.querySelectorAll("button")[0],link);
});
test("Late details land in reading order without moving what is already open",t=>{
  const {timeline:tl}=setup(t);
  const call=fields=>tl.put({role:"activity",id:1,text:"Grep",...fields});
  call({status:"inProgress",model:"Opus 5.5"});
  const info=tl.lastGroup.body.children[0].children[1];
  const before=[...info.children];
  assert.deepEqual(texts(info),["Model","Opus 5.5","Tool","Grep"]);
  call({status:"inProgress",target:"fn main",args:[["Pattern","fn main"],["Path","src"]]});
  call({status:"failed",error:"Timed out",report:"3 files"});
  assert.deepEqual(texts(info),["Pattern","fn main","Path","src","Result","3 files","Model","Opus 5.5",
    "Error","Timed out","Tool","Grep"]);
  assert.ok(before.every(node=>info.children.includes(node)));
  call({args:[["Pattern","fn main"]]});
  assert.ok(!texts(info).includes("Path"));
});
test("Parallel, repeated and late reports settle each call once, and stopping keeps its details",t=>{
  const {timeline:tl}=setup(t);
  const call=(id,status,target)=>tl.put({...tool(id,status,"Read"),target,args:[["File path",target]]});
  call(1,"inProgress","a.rs");call(2,"inProgress","b.rs");call(3,"inProgress","c.rs");
  call(2,"failed","b.rs");call(1,"completed","a.rs");
  for(let i=0;i<2;i++){call(1,"inProgress","a.rs");call(2,"inProgress","b.rs");}
  const group=tl.lastGroup;
  assert.deepEqual([tl.active.size,group.total,group.done,group.bad],[1,3,1,1]);
  // A retry gives an abandoned call its row back.
  call(3,"unknown","c.rs");assert.equal(tl.active.size,0);
  call(3,"inProgress","c.rs");assert.equal(tl.active.size,1);
  tl.finish("interrupted");
  assert.deepEqual(group.body.children.map(row=>row.children[0]["aria-label"]),
    ["Read file, a.rs, Succeeded","Read file, b.rs, Failed","Read file, c.rs, Interrupted"]);
  assert.deepEqual(texts(group.body.children[2].children[1]).slice(0,2),["File path","c.rs"]);
});
test("Browser, computer and delegated calls name their action, worker and model",()=>{
  for(const [call,label,detail,icon] of [
    [{text:"mcp__playwright__browser_click",target:"Submit"},"Browser","click · Submit","browser"],
    [{text:"mcp__Claude_in_Chrome__navigate",target:"https://example.org"},"Browser","navigate · https://example.org","browser"],
    [{kind:"mcpToolCall",text:"cua_repl · js"},"Computer","js","computer"],
    [{text:"mcp__computer-use__left_click",target:"Preview"},"Computer","left click · Preview","computer"],
    [{text:"mcp__nodes__evacuate",target:"n1"},"evacuate","n1","tool"],
    [{text:"Agent",target:"Audit login",worker:"Explore",model:"Sonnet 5.5"},"Agent","Audit login · Explore · Sonnet 5.5","collabAgentToolCall"],
    [{kind:"collabAgentToolCall",text:"Agent · spawnAgent",target:"Audit login",model:"Astra 6.3"},"Agent","Audit login · Astra 6.3","collabAgentToolCall"],
    [{kind:"mcpToolCall",text:"fern · worker_start",target:"CLI picker",worker:"w3"},"Fern","worker start · CLI picker · w3","fern"],
    [{text:"tasks · 2 subagents",worker:"Researcher, Coder"},"Tasks","2 subagents · Researcher, Coder","tasks"],
    [{text:"Read",target:"a.rs",model:"Opus 5.5"},"Read file","a.rs","read"],
    [{kind:"webSearch",action:"openPage",text:"Web search",target:"https://example.org"},"Open page","https://example.org","openPage"],
    [{kind:"webSearch",action:"constructor",text:"Web search",target:"q"},"Search web","q","webSearch"]
  ]){
    const result=operation(call);
    assert.deepEqual([result.label,result.detail,result.icon],[label,detail,icon],JSON.stringify(call));
  }
});
test("Malformed details and unsafe links never render",t=>{
  const {timeline:tl,nodes}=setup(t);
  tl.put({...tool(1,"completed","WebFetch"),target:"docs",more:-1,report:{text:"private"},error:["private"],worker:7,model:null,
    args:[["Prompt",{text:"private"}],["private"],"private",["Prompt","Summarize"],["","private"]],
    sources:[null,"private",{url:"javascript:private"},{url:"https://user:private@example.org"},{url:"file:///private"},
      {title:"Titled",url:"https://user:private@example.org"},{title:7,url:"https://example.org/a"}]});
  tl.put({...tool(2,"completed","Read"),args:"private",sources:{url:"https://example.org/private"}});
  const [first,second]=tl.lastGroup.body.children.map(row=>row.children[1]);
  assert.deepEqual(texts(first),["Target","docs","Prompt","Summarize","Sources","Titledhttps://example.org/a","Tool","WebFetch"]);
  assert.deepEqual(first.querySelectorAll("button").map(node=>node.title),["https://example.org/a"]);
  assert.deepEqual(texts(second),["Tool","Read"]);
  assert.doesNotMatch(nodes.messages.textContent,/private/);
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

test("Tool progress belongs to its active call and disappears on completion",t=>{
  const {timeline:tl,nodes}=setup(t);
  tl.put(tool("read","inProgress","Read"));tl.put(tool("test","inProgress"));
  const progress={type:"progress",id:"read",detail:"Reading src/slug.py"};
  tl.update(progress);tl.update({type:"progress",id:"test",detail:"3s"});
  assert.match(nodes.messages.textContent,/Reading src\/slug.py.*3s/);
  tl.state("turn",true);assert.doesNotMatch(nodes.messages.textContent,/Reading src\/slug.py/);
  tl.state("turn");tl.put(tool("read","completed","Read"));tl.update(progress);
  assert.doesNotMatch(nodes.messages.textContent,/Reading src\/slug.py/);
  assert.match(nodes.messages.textContent,/3s/);
});
