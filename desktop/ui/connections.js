// Names and status from the snapshots in cli/src/connections.rs. Each client keeps its own servers,
// sign-ins and approvals, so this panel can ask what is there and never change it.
const clients={codex:"Codex",claude:"Claude Code",agy:"Antigravity"};
// Whether a standard and a full access worker reach your servers. WORKERS in Rust decides this.
const workers={codex:[false,false],claude:[false,true],agy:[true,true]};
const states={
  connected:["Connected","on"],
  configured:["On, not tested",""],
  auth:["Sign-in needed","act"],
  approval:["Approval needed","act"],
  unchecked:["Folder not trusted","act"],
  denied:["Declined","off"],
  disabled:["Off","off"],
  failed:["Not working","bad"],
};
const problems={missing:"Not installed",timeout:"No answer in time",config:"Bad settings file",workspace:"No workspace",failed:"No answer"};
const setup={
  codex:"Add a server with `codex mcp add`, then sign in with `codex mcp login`.",
  claude:"Add a server with `claude mcp add`. Open Claude Code in this workspace to trust the folder and approve its servers, then use `/mcp` to sign in.",
  agy:"Add a server with `agy mcp add`, then use `/mcp` in Antigravity to sign in.",
};

const seen=new Map(), checking=new Set();
let epoch=0, draw=()=>{};

const el=(tag,text="",cls="")=>{
  const node=document.createElement(tag);
  node.textContent=text;
  if(cls)node.className=cls;
  return node;
};
const heading=(text,scope)=>{
  const node=el("th",text);
  node.setAttribute("scope",scope);
  if(scope==="rowgroup")node.colSpan=4;
  return node;
};
const row=(...cells)=>{
  const node=el("tr");
  node.append(...cells);
  return node;
};

function keep(snapshot,harness){
  if(!Object.hasOwn(clients,harness))return;
  const {state="ok",complete=true,checked_ms:at=Date.now(),workspace,rosetta}=snapshot;
  // Servers can differ by folder, so never compare two workspaces.
  for(const [other,view] of seen)if(workspace && view.workspace && view.workspace!==workspace)seen.delete(other);
  const servers=new Map();
  for(const server of Array.isArray(snapshot.servers)?snapshot.servers:[]){
    // Fern adds its own server to every chat itself.
    if(typeof server?.name==="string" && server.name!=="fern")servers.set(server.name,server);
  }
  // Only a check looks at the program itself, so a later answer from a chat keeps what it found.
  seen.set(harness,{state,complete,at,workspace,servers,rosetta:rosetta??seen.get(harness)?.rosetta});
}

function note(harness){
  if(checking.has(harness))return "Checking…";
  const view=seen.get(harness);
  if(!view)return "Not checked";
  if(view.state!=="ok")return problems[view.state]||problems.failed;
  // The answer can come from a check or from a chat that opened.
  const time=new Date(view.at).toLocaleTimeString([],{hour:"numeric",minute:"2-digit"});
  return "As of "+time+(view.complete?"":", some not shown")+(view.rosetta?". Intel version":"");
}

// A label, and a tone when the client reported this server.
function cell(harness,name){
  const view=seen.get(harness), server=view?.servers.get(name);
  if(!server){
    if(view?.state==="missing")return [problems.missing];
    return [view?.state!=="ok"?"Not checked":view.complete?"Not set up":"Not listed"];
  }
  const {status,tools}=server;
  const [label,tone]=Object.hasOwn(states,status)?states[status]:["Unknown",""];
  if(status==="configured" && harness==="codex")return ["No tools reported",tone];
  if(status==="connected" && tools)return [label+" · "+tools.length+(tools.length===1?" tool":" tools"),tone];
  return [label,tone];
}

function outcome(harness){
  const {rosetta}=seen.get(harness), name=clients[harness];
  return answer(harness)+(rosetta?" This "+name+" is built for Intel, so macOS can warn about Fern when it starts. Install its Apple silicon version. The Intel one stops working in macOS 28.":"");
}
function answer(harness){
  const {state,servers}=seen.get(harness), name=clients[harness];
  if(state==="missing")return name+" was not found. Install it, then check again.";
  if(state==="timeout")return name+" did not answer in time. Try again.";
  if(state==="config")return "Antigravity could not read its settings file ~/.gemini/config/mcp_config.json. Fix or remove it, then check again.";
  if(state==="workspace")return "Choose a workspace, then check again.";
  if(state!=="ok")return "Could not check "+name+". Open "+name+" in this workspace to see why.";
  const waiting=[...servers.values()].filter(({status})=>states[status]?.[1]==="act").length;
  return name+" lists "+servers.size+(servers.size===1?" server.":" servers.")+
    (waiting?" "+waiting+(waiting===1?" needs":" need")+" you. See Set up access.":"");
}

// Show a snapshot. Call this with nothing when the chat or workspace changes, because the old
// answers no longer apply and a check still running must not bring them back.
export function observeConnections(snapshot){
  if(snapshot)keep(snapshot,snapshot.harness);
  else{
    epoch++;
    seen.clear();checking.clear();
  }
  draw();
}

// `refresh(harness)` runs only when the user presses a check button. It resolves to a snapshot.
// A rejection shows as a failed check, without its text.
export function initConnections(root,refresh){
  const names=Object.keys(clients);
  const table=el("table"), head=el("thead"), servers=el("tbody"), access=el("tbody");
  const status=el("p"), actions=el("div","","actions"), guide=el("details"), list=el("dl");
  const notes={}, buttons={};

  head.append(row(heading("Server","col"),...names.map(harness=>{
    const node=heading(clients[harness],"col");
    node.append(notes[harness]=el("small"));
    return node;
  })));
  access.append(row(heading("In Fern workers","rowgroup")),...["Standard","Full access"].map((title,full)=>
    row(heading(title,"row"),...names.map(harness=>el("td",!workers[harness][full]?"Fern tools only":
      full?"Your servers, without prompts":"Your servers. Calls that would ask are declined.")))));
  table.setAttribute("aria-label","Servers by client, in chats and in workers");
  table.append(head,servers,access);

  async function check(harness){
    if(checking.has(harness))return;
    const token=epoch;
    checking.add(harness);
    status.textContent="Checking "+clients[harness]+"…";
    draw();
    let snapshot;
    try{snapshot=await refresh(harness);}catch{ /* The reason can quote the client's setup. */ }
    if(token!==epoch)return;
    checking.delete(harness);
    keep(snapshot||{state:"failed"},harness);
    status.textContent=outcome(harness);
    draw();
  }
  status.setAttribute("role","status");
  for(const harness of names){
    const button=buttons[harness]=el("button"), steps=el("dd");
    button.type="button";
    button.onclick=()=>check(harness);
    actions.append(button);
    // Backticks mark a command.
    steps.append(...setup[harness].split("`").map((text,i)=>i%2?el("code",text):text));
    list.append(el("dt",clients[harness]),steps);
  }
  guide.append(el("summary","Set up access"),
    el("p","Sign-ins stay in the client you set up. To open it here, choose one of its models and use Advanced."),list);

  draw=()=>{
    if(!seen.size && !checking.size)status.textContent="";
    for(const harness of names){
      notes[harness].textContent=note(harness);
      // A disabled button would drop keyboard focus in the middle of a check.
      buttons[harness].setAttribute("aria-disabled",String(checking.has(harness)));
      buttons[harness].textContent="Check "+clients[harness]+(seen.has(harness)?" again":"");
    }
    const found=new Set([...seen.values()].flatMap(view=>[...view.servers.keys()]));
    const rows=[...found].sort((a,b)=>a.localeCompare(b)).map(name=>
      row(heading(name,"row"),...names.map(harness=>{
        const [label,tone]=cell(harness,name), node=el("td",label);
        if(tone===undefined)node.className="none";
        else node.dataset.tone=tone;
        return node;
      })));
    if(!rows.length){
      const answered=[...seen.values()].some(view=>view.state==="ok" && view.complete);
      const empty=el("td",answered?"No servers in the clients that answered.":"Nothing reported yet.","none");
      empty.colSpan=4;
      rows.push(row(empty));
    }
    servers.replaceChildren(row(heading("In your chats","rowgroup")),...rows);
  };
  root.replaceChildren(
    el("p","Each client keeps its own servers and sign-ins. Fern reads names and status, and never copies access from one client to another."),
    table,actions,
    el("p","A check runs that client in this workspace and can start the servers you set up in it. Only check a folder you trust."),
    status,guide);
  draw();
}
