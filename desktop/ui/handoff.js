// One card for each tool call the driver asks another signed-in client to make. Rust keeps and checks
// the request (cli/src/handoff.rs), so an answer from here is only its number and a client.
//
// The chat calls
//   receive(event)  for every "handoff" event.
//   observe(snapshot)  with the connections a session reported. They word the card and allow nothing.
//   reset()  when the chat changes.
// The card calls
//   answer({request,client})  with the client the person allowed, or null to decline.
//   stop({request})  to end a running handoff.
//   deliver(text,event)  with the outcome, worded for the driver, and its last event. Show it to the
//     person before the driver gets it, and return something once it is on screen.
const SETTLE=400;
const clients={codex:"Codex",claude:"Claude Code",agy:"Antigravity"};
const nameOf=client=>Object.hasOwn(clients,client)?clients[client]:"The other client";

const el=(tag,value="",cls="")=>{
  const node=document.createElement(tag);
  node.textContent=value;
  node.className=cls;
  return node;
};

function outcome({client,server,operation,status,reason,other,tools},text){
  const name=nameOf(client), call=server+" · "+operation;
  const after=other?" It then started "+other+", so Fern ended its session.":"";
  if(status==="done")return name+" ran "+call+" once with the approved arguments."+after;
  if(status==="failed")return name+" tried "+call+" and reported a failure."+after;
  if(status!=="not_run")return "Fern cannot tell whether "+call+" ran. Check "+server+" before asking for it again.";
  switch(reason){
    case "declined":
      if(typeof text?.declined!=="string")throw new Error("Missing handoff declined prompt.");
      return text.declined.replace("FERN_CALL",()=>call);
    case "busy":return "Too many requests were already waiting, so "+call+" did not run.";
    case "unreported":return tools?.length
      ?name+" does not list "+operation+" on "+server+", so nothing ran. It lists "+tools.join(", ")+"."
      :name+" lists no connected server named "+server+", so nothing ran. Settings > MCP servers shows the names each client uses.";
    case "strayed":return name+" started "+(other||"something else")+" instead, so Fern ended its session. The approved call did not run. Fern cannot undo what had already started.";
    case "skipped":return name+" finished without calling "+call+".";
    case "stopped":return "The handoff was stopped before "+call+" ran.";
    case "late":return name+" took too long, so Fern ended its session before "+call+" ran.";
    default:return name+" could not start or finish its session, so "+call+" did not run.";
  }
}

// What the driver is told. Every line of the other agent's reply is quoted, so none can pass for the
// person's own words.
export function report(event,text){
  const summary="Handoff update from Fern: "+outcome(event,text);
  if(!event.reply)return summary;
  if(typeof text?.reply!=="string")throw new Error("Missing handoff reply prompt.");
  const quoted=event.reply.split(/\r\n|[\n\r\u2028\u2029]/).map(line=>"> "+line).join("\n");
  return summary+"\n\n"+text.reply.replace("FERN_CLIENT",()=>nameOf(event.client))+"\n\n"+quoted;
}

export function createHandoffs({mount,answer,stop,deliver,error,text,changed=()=>{},now=()=>performance.now()}){
  const entries=new Map(), seen=new Map();
  let card=null, settled=-Infinity;
  // Say when the call does not fit above its buttons, and let the keyboard scroll it then. The line itself
  // takes room, so it is left out while measuring.
  const measure=()=>{
    if(!card)return;
    const {call,rest}=card;
    rest.hidden=true;
    rest.hidden=call.scrollHeight<=call.clientHeight;
    call.tabIndex=rest.hidden?-1:0;
  };
  const sizes=new ResizeObserver(measure);
  mount.className="handoffs";
  mount.hidden=true;
  mount.setAttribute("role","region");
  mount.setAttribute("aria-label","Handoff requests");

  const lists=(client,{server,operation})=>(seen.get(client)||[]).some(row=>
    row.name===server && row.status==="connected" && row.tools?.includes(operation));
  // Ignore a double click, or a press on a card that just appeared under the pointer.
  const early=event=>event.detail>1 || now()<settled;

  function show(){
    const [entry]=entries.values();
    if(entry && card?.entry===entry && card.state===entry.state){card.count();return;}
    const inside=mount.contains(document.activeElement);
    settled=now()+SETTLE;
    card=entry?build(entry):null;
    mount.hidden=!card;
    mount.parentElement?.classList.toggle("calling",!!card);
    mount.replaceChildren(...card?[card.node]:[]);
    sizes.disconnect();
    if(card)sizes.observe(card.call);
    measure();
    if(card && inside)card.node.focus({preventScroll:true});
    changed();
  }

  function build(entry){
    const node=el("div"), call=el("div","","call"), waiting=el("span","","queue"), actions=el("div","","actions"), buttons=[];
    const rest=el("span","Scroll to read the rest of the call.","rest");
    rest.hidden=true;
    actions.append(rest);
    const button=(label,cls,act)=>{
      const press=el("button",label,cls);
      press.type="button";
      press.onclick=event=>{if(!early(event))act();};
      buttons.push(press);actions.append(press);
    };
    const lock=on=>{for(const press of buttons)press.disabled=on;};
    waiting.setAttribute("role","status");
    node.tabIndex=-1;
    node.setAttribute("role","group");
    const title=entry.state==="ask"?ask(entry,button):running(entry,button,lock);
    node.setAttribute("aria-label",title[0].textContent);
    call.setAttribute("role","group");
    call.setAttribute("aria-label","The call");
    call.append(waiting,...title);
    node.append(call,actions);
    const current={entry,state:entry.state,node,call,rest,lock,count(){
      const rest=entries.size-1;
      waiting.textContent=rest?rest+" more waiting":"";
    }};
    current.count();
    return current;
  }

  function ask(entry,button){
    const driver=nameOf(entry.driver), only=entry.clients.length===1;
    const name=only?nameOf(entry.clients[0]):"The client you choose";
    const known=entry.clients.filter(client=>lists(client,entry));
    const best=only?entry.clients[0]:known[0];
    const facts=el("dl");
    for(const [label,value] of [["Tool",entry.server+" · "+entry.operation],["Resource",entry.resource],["Recipient",entry.recipient||"None named"]])
      facts.append(el("dt",label),el("dd",value));
    button("Decline","",()=>decide(entry,null));
    for(const client of entry.clients)
      button("Allow "+nameOf(client)+" once",client===best?"positive":"",()=>decide(entry,client));
    return [
      el("strong","Let "+(only?name:"another client")+" make this call?"),
      el("p",driver+" says it cannot reach this tool. "+name+" uses its own sign-in, in a new session in this workspace. "+entry.clients.map(c=>entry.routes[c]).join(" or ")+". Native rules may allow actions before Fern can stop them."),
      facts,
      el("pre",entry.arguments),
      ...entry.repeat?[el("p","You declined this same call earlier in this session.","repeat")]:[],
      el("p",(known.length?known.map(nameOf).join(" and ")+" listed this tool earlier. Fern checks again before the call.":
        "Fern first checks that "+(only?name:"the client")+" lists this tool. If it does not, nothing runs.")+
        " This allows the exact call above, once. Fern ends the session if it starts anything else. You see the reply first and choose whether "+driver+" gets it.","scope")
    ];
  }

  function running(entry,button,lock){
    const name=nameOf(entry.client), checking=entry.state==="checking";
    button("Stop","",()=>{
      lock(true);
      Promise.resolve(stop({request:entry.request})).catch(reason=>{lock(false);error(reason);});
    });
    return [
      el("strong",checking?"Checking what "+name+" can reach…":name+" is making the call…"),
      el("p",entry.server+" · "+entry.operation)
    ];
  }

  // The next event moves the card on, so a failed answer is the only thing to handle here.
  async function decide(entry,client){
    const {lock}=card;
    lock(true);
    try{await answer({request:entry.request,client});}
    catch(reason){
      error(reason);
      if(client){lock(false);return;}
      // Nothing runs without a yes, so a no holds even when Rust never heard it.
      if(entries.get(entry.request)!==entry)return;
      entries.delete(entry.request);
      finish({...entry,status:"not_run",reason:"declined"});
      show();
    }
  }

  function finish(event){
    const summary=report(event,text);
    let queued;
    try{queued=deliver(summary,event);}catch{ /* Show the outcome instead of losing it. */ }
    if(!queued)error(summary);
  }

  return {
    receive(event){
      const {request,state}=event;
      if(state==="ask")entries.set(request,{...event});
      else if(state==="done"){entries.delete(request);finish(event);}
      else if(entries.has(request))Object.assign(entries.get(request),{state,client:event.client});
      // A window that opens during a handoff gets the whole call with its state.
      else if(event.operation)entries.set(request,{...event});
      show();
    },
    observe(snapshot){
      if(snapshot?.harness && Array.isArray(snapshot.servers))seen.set(snapshot.harness,snapshot.servers);
    },
    reset(){entries.clear();seen.clear();show();},
    // A running handoff ends with its chat, so the chat can keep its other controls off until then.
    get busy(){return [...entries.values()].some(entry=>entry.state!=="ask");},
    get size(){return entries.size;}
  };
}
