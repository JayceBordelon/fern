// Each client keeps its own servers and sign-ins. Keep display names local to Settings.
// Handoffs use the original names and tool lists from cli/src/connections.rs.
import {element as el,mark} from "./marks.js";

const clients={
  claude:{name:"Claude Code",family:"opus",login:"Use `/mcp` in Claude Code to sign in."},
  codex:{name:"Codex",family:"gpt",login:"Sign in with `codex mcp login <server-id>`."},
  agy:{name:"Antigravity",family:"gemini",login:"Sign in with `/mcp` for user servers or `/plugin` for plugins."},
};
const access={
  none:"Fern agents can't use these servers.",
  full:"Only Fern agents with full access can use these servers.",
  all:"Fern agents can use these servers.",
};
const states={
  connected:["Connected","on"],
  configured:["On, not tested"],
  auth:["Sign-in required","act"],
  approval:["Approval required","act","Open Claude Code in this workspace and approve the MCP server."],
  unchecked:["Workspace untrusted","act","Open Claude Code in this workspace and review the trust prompt."],
  denied:["Rejected"],
  disabled:["Disabled"],
  failed:["Failed to connect","bad","Check the MCP server with `/mcp` in Claude Code, then retry."],
};
const problems={
  missing:["Not installed","Install the client, then check again."],
  timeout:["Check timed out","Retry the check when the client is ready."],
  config:["Invalid MCP config","Fix the JSON in `~/.gemini/config/mcp_config.json`, then retry."],
  workspace:["No workspace","Choose a workspace, then check again."],
  failed:["No response","Open the client in this workspace, then retry the check."],
};
const codexNames={codex_apps:"Codex apps",codex_app:"Codex app",cua_repl:"Computer use",node_repl:"Node.js REPL"};

function display(harness,{name,plugin}){
  if(harness==="claude"){
    if(name.startsWith("claude.ai "))return [name.slice(10),"claude.ai connector"];
    const match=/^plugin:([^:]+):([^:]+)$/.exec(name);
    if(match)return [words(match[2]),match[1]===match[2]?"plugin":words(match[1])+" plugin"];
  }
  if(harness==="codex" && Object.hasOwn(codexNames,name))
    return [codexNames[name],name==="codex_apps"?"built in":""];
  // Antigravity lists the user config and enabled plugins in separate commands.
  if(harness==="agy")return [words(name),plugin?"plugin":"user"];
  return [words(name),""];
}
function words(name){
  return name.replaceAll("_"," ").replace(/^./,c=>c.toUpperCase());
}

// Only these fixed instructions contain code. Never use a command or error from a client.
function hint(text,cls=""){
  const p=el("p",cls);
  p.append(...text.split("`").map((part,i)=>i%2?el("code","",part):part));
  return p;
}

const seen=new Map(), checking=new Set();
let epoch=0, draw=()=>{};

function keep(snapshot,harness){
  if(!Object.hasOwn(clients,harness))return;
  const {state="ok",complete=true,checked_ms:at=Date.now(),workspace,rosetta,workers}=snapshot;
  const problem=state==="ok"?null:Object.hasOwn(problems,state)?problems[state]:problems.failed;
  // Sessions omit the workspace ID. A check supplies it until the chat changes.
  for(const [other,view] of seen)if(workspace && view.workspace && view.workspace!==workspace)seen.delete(other);
  const previous=seen.get(harness), servers=new Map();
  for(const server of Array.isArray(snapshot.servers)?snapshot.servers:[]){
    if(problem || typeof server?.name!=="string" || server.name==="fern")continue;
    const {name,status,tools}=server;
    const [label,source]=display(harness,server);
    let [text,tone="",step]=Object.hasOwn(states,status)?states[status]:["Unknown"];
    if(status==="auth")step=clients[harness].login;
    if(status==="configured" && harness==="codex")text="No tools reported";
    // Claude's list checks health but only a session reports tools.
    const count=status==="connected"?(Array.isArray(tools)?tools.length:previous?.servers.get(name)?.count):undefined;
    servers.set(name,{id:name,label,source,text,tone,step,count,status});
  }
  const rows=[...servers.values()].sort((a,b)=>Number(!!b.step)-Number(!!a.step)||a.label.localeCompare(b.label));
  seen.set(harness,{problem,complete,at,servers,rows,workers,pluginsUnavailable:snapshot.plugins_unavailable,
    workspace:workspace??previous?.workspace,rosetta:rosetta??previous?.rosetta});
}

function summary(view){
  if(!view)return ["Not checked"];
  const {rows,problem}=view;
  if(problem)return [problem[0],"bad"];
  if(!view.complete)return ["Partial list","act"];
  if(!rows.length)return ["No MCP servers"];
  const needs=rows.filter(row=>row.step).length;
  const connected=rows.filter(row=>row.status==="connected").length;
  const count=connected?connected+" connected":"";
  if(needs)return [needs+(needs===1?" requires action":" require action"),"act",count];
  return [count||rows.length+" listed"];
}

function serverRow({id,label,source,text,tone,step,count}){
  const row=el("li"), name=el("span","server-name",label), report=el("span","server-report");
  const status=el("span","server-status",text);
  if(source)name.append(el("span","source",source));
  if(id!==label){
    name.title=id;
    name.append(el("span","sr","Server ID "+id));
  }
  status.dataset.tone=tone;
  report.append(status);
  if(count!=null)report.append(el("span","tools",count+(count===1?" tool":" tools")));
  row.append(name,report);
  if(step)row.append(hint(step,"step"));
  return row;
}

function content(harness,view){
  const parts=[], {name,login}=clients[harness], rows=view?.rows??[];
  if(view?.rosetta)parts.push(hint("This version of "+name+" is built for Intel. macOS may warn about Fern when it starts. Install the Apple silicon version before macOS 28.","notice"));
  if(view?.problem){
    parts.push(hint(view.problem[1].replace("the client",name)));
    return parts;
  }
  if(view?.pluginsUnavailable)parts.push(hint("Could not read Antigravity plugins. Check `agy plugin list --json`.","notice"));
  else if(view && !view.complete)parts.push(hint("Some MCP servers may be missing. Check the list in "+name+".","notice"));
  if(rows.length){
    const list=el("ul");
    list.setAttribute("role","list");
    list.append(...rows.map(serverRow));
    parts.push(list);
  }
  const empty=view?.complete && !rows.length;
  parts.push(hint((empty?"No MCP servers. Use":"Add an MCP server with")+" `"+harness+" mcp add`."+
    (empty||rows.some(row=>row.status==="auth")?"":" "+login)));
  if(Object.hasOwn(access,view?.workers))parts.push(hint(access[view.workers],"workers"));
  return parts;
}

// Reset on a new chat or workspace. A late reply must not bring the old answers back.
export function observeConnections(snapshot){
  if(snapshot)keep(snapshot,snapshot.harness);
  else{
    epoch++;
    seen.clear();checking.clear();
  }
  draw(!snapshot);
}

export function initConnections(root,refresh){
  const sections=new Map(), instructions=el("p","","Checks run on demand and can start MCP servers. Check only trusted workspaces.");
  instructions.id="connection-warning";
  const lead=el("div","connection-intro");
  lead.append(el("p","","Each client manages MCP authentication. Fern shows server IDs, origins, status and tool counts."),instructions);

  function section(harness){
    const {name,family}=clients[harness], node=el("section"), header=el("div","client-head");
    const toggle=el("button","client-toggle"), button=el("button","client-check","Check");
    const title=el("strong","",name), totals=el("span","totals"), time=el("span","checked");
    const body=el("div","client-servers"), live=el("span","sr");
    node.dataset.client=harness;
    body.id="connections-"+harness;
    title.id=body.id+"-name";
    node.setAttribute("aria-labelledby",title.id);
    toggle.type=button.type="button";
    toggle.setAttribute("aria-controls",body.id);
    toggle.append(mark(family),title,totals);
    const open=value=>{
      toggle.setAttribute("aria-expanded",String(value));
      body.hidden=!value;
    };
    toggle.onclick=()=>open(body.hidden);
    button.append(el("span","sr"," "+name));
    button.setAttribute("aria-describedby",instructions.id);
    live.setAttribute("role","status");
    header.append(toggle,time,button);
    node.append(header,body,live);

    let rendered=null;
    function render(){
      const view=seen.get(harness), busy=checking.has(harness);
      const [count,tone="",also]=summary(view);
      totals.textContent=count;
      if(also)totals.prepend(el("span","",also+" · "));
      totals.dataset.tone=tone;
      time.textContent=busy?"Checking…":view?"As of "+new Date(view.at).toLocaleTimeString([],{hour:"numeric",minute:"2-digit"}):"";
      // aria-disabled keeps keyboard focus on Check throughout a refresh.
      button.setAttribute("aria-disabled",String(busy));
      body.setAttribute("aria-busy",String(busy));
      if(view!==rendered){
        body.replaceChildren(...content(harness,view));
        rendered=view;
      }
      if(!view && !busy)live.textContent="";
    }
    button.onclick=async()=>{
      if(checking.has(harness))return;
      const token=epoch;
      checking.add(harness);
      live.textContent="Checking "+name+"…";
      render();
      let snapshot;
      try{snapshot=await refresh(harness);}catch{ /* The reason can quote the client's setup. */ }
      if(token!==epoch)return;
      checking.delete(harness);
      keep(snapshot||{state:"failed"},harness);
      draw();
      live.textContent=name+". "+totals.textContent+".";
    };
    return {node,open,render};
  }

  for(const harness of Object.keys(clients))sections.set(harness,section(harness));
  let current;
  function order(){
    const driver=document.getElementById("chat-driver").value;
    const first=sections.has(driver)?driver:"claude";
    if(first===current)return;
    current=first;
    const names=[first,...[...sections.keys()].filter(key=>key!==first)];
    root.replaceChildren(lead,...names.map(key=>{
      const item=sections.get(key);
      item.open(key===first);
      return item.node;
    }));
  }
  const preferences=document.getElementById("preferences");
  document.getElementById("connections-panel").addEventListener("toggle",order);
  preferences.addEventListener("toggle",order);
  // The model picker updates the hidden chat driver before the change reaches Settings.
  preferences.addEventListener("change",order);
  draw=reset=>{
    if(reset)current=null;
    order();
    for(const item of sections.values())item.render();
  };
  draw();
}
