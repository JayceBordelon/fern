import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {test} from "node:test";
import {initConnections,observeConnections} from "../ui/connections.js";
import {chrome,desktop} from "./sidebar-page.mjs";

const styles=readFileSync(new URL("../ui/connections.css",import.meta.url),"utf8");
const clients=["claude","codex","agy"];

function element(tag){
  return {tag,children:[],dataset:{},className:"",
    append(...nodes){this.children.push(...nodes);},
    prepend(...nodes){this.children.unshift(...nodes);},
    replaceChildren(...nodes){this.children=nodes;},
    setAttribute(name,value){this[name]=value;},
    addEventListener(name,fn){this["on"+name]=fn;},
    all(match){return this.children.flatMap(node=>node.tag?[...match(node)?[node]:[],...node.all(match)]:[]);},
    find(cls){return this.all(node=>node.className===cls)[0];},
    get textContent(){return this.children.map(node=>node.textContent??node).join("");},
    set textContent(text){this.children=text?[String(text)]:[];},
    set innerHTML(_){assert.fail("Client text must stay text");}
  };
}

// Each request stays in flight until the test supplies that client's snapshot.
function setup(){
  const driver={value:"claude"}, prefs=element("dialog"), panel=element("details");
  const nodes={"chat-driver":driver,preferences:prefs,"connections-panel":panel};
  globalThis.document={createElement:element,getElementById:id=>nodes[id]};
  observeConnections();
  const root=element("div"), asked=[];
  initConnections(root,harness=>new Promise((resolve,reject)=>asked.push({harness,resolve,reject})));
  const section=key=>root.children.find(node=>node.dataset.client===key);
  const button=key=>section(key).find("client-check");
  const press=key=>button(key).onclick();
  return {root,asked,section,button,press,
    change(key){driver.value=key;prefs.onchange();},
    rows:key=>section(key).all(node=>node.tag==="li"),
    async check(key,snapshot){
      const done=press(key), request=asked.at(-1);
      assert.equal(request.harness,key);
      if(snapshot instanceof Error)request.reject(snapshot);
      else request.resolve(snapshot);
      await done;
    },
  };
}
const server=(name,status="connected",tools)=>({name,status,tools});

test("The chat client opens first. Every client has its own setup, mark and agent access policy",()=>{
  const ui=setup();
  for(const [harness,logo,login,workers,access] of [
    ["claude","claude",["/mcp"],"full","Only Fern agents with full access can use these servers."],
    ["codex","openai",["codex mcp login <server-id>"],"none","Fern agents can't use these servers."],
    ["agy","gemini",["/mcp","/plugin"],"all","Fern agents can use these servers."],
  ]){
    ui.change(harness);
    const sections=ui.root.children.slice(1), first=sections[0], toggle=first.find("client-toggle");
    assert.deepEqual(sections.map(n=>n.dataset.client),[harness,...clients.filter(key=>key!==harness)]);
    assert.deepEqual(sections.map(n=>n.find("client-servers").hidden),[false,true,true]);
    assert.equal(toggle["aria-controls"],first.find("client-servers").id);
    assert.ok(toggle.find("lab "+logo));
    assert.equal(first.find("totals").textContent,"Not checked");
    assert.deepEqual(first.all(n=>n.tag==="code").map(n=>n.textContent),[harness+" mcp add",...login]);
    toggle.onclick();
    assert.equal(toggle["aria-expanded"],"false");
    observeConnections({harness,workers,servers:[server("docs")]});
    assert.equal(first.find("workers").textContent,access);
    assert.ok(first.find("client-servers").hidden);
  }
  assert.deepEqual(ui.asked,[]);
  assert.match(ui.root.textContent,/server IDs, origins, status and tool counts/);
  assert.match(ui.root.textContent,/on demand and can start MCP servers/);
  assert.doesNotMatch(ui.root.textContent,/connections|Not set up|\x60/i);
});

test("Only the requesting client gets busy. A reset drops late replies without ending a newer check",async()=>{
  const ui=setup(), button=ui.button("claude"), section=ui.section("claude");
  const late=ui.press("claude");
  await ui.press("claude");
  assert.equal(ui.asked.length,1);
  assert.equal(button["aria-disabled"],"true");
  assert.equal(button.disabled,undefined);
  assert.equal(ui.button("agy")["aria-disabled"],"false");
  assert.equal(section.find("checked").textContent,"Checking…");
  observeConnections();
  const next=ui.press("claude");
  ui.asked[0].resolve({servers:[server("old")]});
  await late;
  assert.equal(button["aria-disabled"],"true");
  assert.deepEqual(ui.rows("claude"),[]);
  ui.asked[1].resolve({servers:[],workspace:"new"});
  await next;
  assert.equal(ui.button("claude"),button);
  assert.equal(button["aria-disabled"],"false");
  assert.equal(button.textContent,"Check Claude Code");
  assert.equal(section.all(n=>n.role==="status")[0].textContent,"Claude Code. No MCP servers.");
  assert.match(section.textContent,/No MCP servers. Use claude mcp add/);
});

test("Only names, source, status and counts appear, with actionable rows first",async()=>{
  const ui=setup();
  const claude=[
    ["approval","act","project_docs","Project docs","Approval required",/approve the MCP server/],
    ["auth","act","claude.ai Gmail","Gmail","Sign-in required",/\/mcp in Claude Code/,"claude.ai connector"],
    ["unchecked","act","workspace","Workspace","Workspace untrusted",/trust prompt/],
    ["failed","bad","unreachable","Unreachable","Failed to connect",/\/mcp/],
    ["connected","on","plugin:slack:slack","Slack","Connected",null,"plugin"],
    ["disabled","","archived","Archived","Disabled"],
    ["denied","","personal","Personal","Rejected"],
    ["constructor","","<b>notes</b>","<b>notes</b>","Unknown"],
  ];
  const data=claude.map(([status,,name])=>({...server(name,status),url:"CANARY",command:"CANARY",env:{TOKEN:"CANARY"}}));
  await ui.check("claude",{servers:[...data.reverse(),server("fern"),{name:{CANARY:1}}]});
  const rows=ui.rows("claude");
  assert.equal(rows.length,claude.length);
  assert.deepEqual(rows.map(n=>!!n.find("step")),[true,true,true,true,false,false,false,false]);
  for(const [,tone,raw,label,status,step,source] of claude){
    const item=rows.find(n=>n.find("server-name").children[0]===label);
    assert.ok(item,raw);
    if(raw!==label){
      assert.equal(item.find("server-name").title,raw);
      assert.equal(item.find("sr").textContent,"Server ID "+raw);
    }
    assert.equal(item.find("server-status").textContent,status);
    assert.equal(item.find("server-status").dataset.tone,tone,raw+" should have the tone "+(tone||"none"));
    if(tone)assert.ok(styles.includes("#connections [data-tone="+tone+"]"),tone+" has no style");
    assert.equal(item.find("source")?.textContent,source);
    if(step)assert.match(item.find("step").textContent,step);
  }
  assert.equal(ui.section("claude").find("totals").textContent,"1 connected · 4 require action");
  await ui.check("codex",{servers:[server("codex_apps","connected",["CANARY"]),server("GitHub","auth"),server("github","configured")]});
  await ui.check("agy",{servers:[server("github","configured"),{...server("maps","configured"),plugin:true}]});
  assert.deepEqual(ui.rows("codex").map(n=>n.find("server-status").textContent),["Sign-in required","Connected","No tools reported"]);
  assert.match(ui.rows("codex")[0].textContent,/codex mcp login/);
  assert.equal(ui.rows("codex")[1].find("server-name").children[0],"Codex apps");
  assert.equal(ui.rows("codex")[1].find("server-name").title,"codex_apps");
  assert.equal(ui.rows("codex")[1].find("source").textContent,"built in");
  assert.equal(ui.rows("codex")[1].find("tools").textContent,"1 tool");
  assert.deepEqual(ui.rows("agy").map(n=>[n.find("source").textContent,n.find("server-status").textContent]),
    [["user","On, not tested"],["plugin","On, not tested"]]);
  assert.doesNotMatch(ui.root.textContent,/CANARY/);
});

test("A failed or incomplete check never claims an empty client or repeats the error",async()=>{
  const ui=setup(), agy=ui.section("agy");
  for(const [snapshot,label,fix] of [
    [{complete:false,plugins_unavailable:true,servers:[server("files","configured")]},"Partial list",/Could not read Antigravity plugins.*agy plugin list --json/],
    [{complete:false,servers:[]},"Partial list",/Some MCP servers may be missing/],
    [new Error("CANARY"),"No response",/Open Antigravity/],
    [null,"No response",/Open Antigravity/],
    [{state:"constructor"},"No response",/Open Antigravity/],
    [{state:"failed",error:"CANARY"},"No response",/Open Antigravity/],
    [{state:"config",error:"CANARY"},"Invalid MCP config",/Fix the JSON in ~\/\.gemini\/config\/mcp_config\.json/],
    [{state:"workspace"},"No workspace",/Choose a workspace/],
    [{state:"timeout"},"Check timed out",/Retry the check/],
    [{state:"missing"},"Not installed",/Install Antigravity/],
  ]){
    await ui.check("agy",snapshot);
    assert.equal(agy.find("totals").textContent,label);
    assert.match(agy.textContent,fix);
    assert.equal(ui.rows("agy").length,snapshot?.servers?.length??0);
    assert.doesNotMatch(agy.textContent,/No MCP servers|CANARY/);
  }
});

test("A check keeps chat tool counts by exact name, only in this workspace and while connected",async()=>{
  const ui=setup(), harness="claude", name="claude.ai Drive";
  const report=tools=>observeConnections({harness,servers:[server(name,"connected",tools)]});
  const check=(status="connected",workspace="one")=>ui.check(harness,{workspace,servers:[server(name,status),server("drive")]});
  const counts=()=>ui.rows(harness).map(n=>n.find("tools")?.textContent);
  report(["a","b"]);
  await check();
  assert.deepEqual(counts(),["2 tools",undefined]);
  report([]);
  await check();
  assert.deepEqual(counts(),["0 tools",undefined]);
  await check("disabled");
  await check();
  assert.deepEqual(counts(),[undefined,undefined]);
  report(["a"]);
  observeConnections({harness:"codex",workspace:"one",servers:[server(name)]});
  await check("connected","two");
  assert.deepEqual(counts(),[undefined,undefined]);
  assert.deepEqual(ui.rows("codex"),[]);
  observeConnections({harness:"other",servers:[server("unexpected")]});
  assert.doesNotMatch(ui.root.textContent,/unexpected/);
});

test("A chat keeps the Intel hint until the next check of that program",async()=>{
  const ui=setup();
  await ui.check("codex",{servers:[],rosetta:true});
  observeConnections({harness:"codex",servers:[]});
  assert.match(ui.root.textContent,/built for Intel.*Apple silicon.*macOS 28/);
  await ui.check("codex",{servers:[],rosetta:false});
  assert.doesNotMatch(ui.root.textContent,/Intel/);
});

test("A refresh keeps focus and positions, including a long name in a narrow Settings window",
  {skip:chrome?false:"Set CHROME_BIN to run Chromium"},async t=>{
    const {send,evaluate}=await desktop(t,1100,820);
    await evaluate(`{
      const {core}=window.__TAURI__, invoke=core.invoke;
      core.invoke=async (name,args)=>name==="discover_connections"?
        new Promise(resolve=>{window.finish=resolve}):invoke(name,args);
      $("settings").click();
      $("connections-panel").open=true;
      window.panel=$("connections");
      window.positions=()=>Array.from(panel.querySelectorAll("button"),button=>{
        const {x,y,width,height}=button.getBoundingClientRect();
        return [x,y,width,height];
      });
    }
    frame()`);
    assert.equal(await evaluate('$("connections-panel").querySelector("summary").textContent'),"MCP servers");
    for(const [width,count] of [[340,0],[1100,1],[340,40]]){
      await send("Emulation.setDeviceMetricsOverride",{width,height:820,deviceScaleFactor:1,mobile:false});
      const before=await evaluate(`(async()=>{
        const {observeConnections}=await import("./connections.js");
        window.check=panel.querySelector(".client-check");
        window.snapshot={harness:$("chat-driver").value,complete:true,
          servers:Array.from({length:${count}},(_,i)=>({name:i?"Server "+i:"X".repeat(80),
            status:i===2?"auth":"connected",tools:["sample"]}))};
        if(snapshot.servers.length)observeConnections(snapshot);
        check.focus();
        check.scrollIntoView({block:"center"});
        await frame();
        return positions();
      })()`);
      await evaluate("check.click();frame()");
      assert.deepEqual(await evaluate("positions()"),before);
      assert.equal(await evaluate('panel.querySelectorAll("li").length'),count);
      await evaluate('finish(snapshot); frame()');
      // New content can lengthen the list. The control used to load it stays put.
      const after=await evaluate("positions()");
      assert.deepEqual(after[1],before[1]);
      if(count)assert.deepEqual(after,before);
      assert.equal(await evaluate("document.activeElement===check"),true);
      assert.deepEqual(await evaluate(`[$("preferences"),panel,...panel.querySelectorAll("li,.server-name,.client-head")]
        .filter(node=>node.scrollWidth>node.clientWidth).map(node=>node.id||node.className)`),[]);
    }
    assert.deepEqual(await evaluate("errors"),[]);
  });
