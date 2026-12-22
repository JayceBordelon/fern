// The live layer: the lead and its workers sit on one stem above the composer. Messages
// travel along the stem as pulses between the sender and recipient.
import {family,modelName,line} from "./crew.js";

const states={starting:"starting",working:"working",waiting:"waiting",done:"done",failed:"failed",stopped:"stopped",offline:"offline"};
const kinds={note:"Note",question:"Question",answer:"Answer",done:"Done",start:"Started"};
const finals=new Set(["done","failed","stopped"]);
const LIT_MS=1600; // Keep both ends visible through the longest flight (1500 ms).
const leaf=["M11.5 21v-8","M11.5 17Q2 17 2 8Q11.5 8 11.5 17Z","M11.5 13Q11.5 2.5 22 2.5Q22 13 11.5 13Z"];

function el(tag,value="",cls=""){
  const node=document.createElement(tag);
  if(value)node.textContent=value;
  if(cls)node.className=cls;
  return node;
}
const set=(node,value)=>{if(node.textContent!==value)node.textContent=value;};
// Keep surviving controls attached so a live update cannot take focus or interrupt input.
function syncChildren(parent,children){
  const keep=new Set(children);
  for(const old of [...parent.children])if(!keep.has(old))old.remove();
  children.forEach((child,i)=>{
    if(parent.children[i]!==child)parent.insertBefore(child,parent.children[i]||null);
  });
}
const reduced=()=>matchMedia("(prefers-reduced-motion: reduce)").matches;
const composing=event=>event.isComposing||event.keyCode===229;

export function monogram(name){
  return (/\p{L}|\p{N}/u.exec(name||"")?.[0]||"?").toUpperCase();
}

// How much each worker can show, from the room it gets on one line.
export function density(width,count){
  const each=(width-130)/Math.max(1,count);
  return each>=148?"full":each>=86?"short":"dots";
}

// Fold only working seats. Reserve a seat for the count when the row fills up.
export function visible(workers,capacity=Infinity,keep=()=>false){
  const overflow=workers.length>capacity?workers.length-capacity+1:0;
  const folded=new Set(workers.filter(w=>w.state==="working"&&!w.full&&!w.question&&!keep(w)).slice(0,overflow));
  return {shown:workers.filter(w=>!folded.has(w)),folded:folded.size,hidden:[...folded]};
}

export function statusLine(w){
  if(w.state==="starting")return w.title||"Starting";
  if(w.state==="offline")return "Status unavailable";
  if(w.state==="waiting")return w.question?"Asks: "+line(w.question.text,200):w.reason||"Waiting";
  if(w.state==="done")return line(w.reply?.text||w.say||w.title,200)||"Finished";
  if(w.state==="failed")return line(w.reply?.text||w.title,200)||"Failed";
  if(w.state==="stopped")return line(w.reply?.text||w.title,200)||"Stopped";
  return w.say||w.step||w.title||"Working";
}

// A compact summary also accounts for the workers folded into the lead's roster.
export function tally(workers){
  const counts=new Map();
  for(const w of workers)counts.set(w.state,(counts.get(w.state)||0)+1);
  return Object.keys(states).filter(state=>counts.has(state)).map(state=>counts.get(state)+" "+states[state]).join(" · ");
}

export function label(w,name=w.name){
  const state=states[w.state], status=statusLine(w)
  const parts=[name,modelName(w.model)]
  if(status.toLowerCase().split(/\b/,1)[0]!==state)parts.push(state)
  if(w.progress)parts.push(w.progress.join(" of "));
  if(w.full)parts.push("full access");
  parts.push(status)
  return parts.filter(Boolean).join(", ");
}

function ago(at,now=Date.now()){
  const s=Math.max(0,Math.round((now-at)/1000));
  if(s<45)return "now";
  if(s<3600)return Math.round(s/60)+" min ago";
  return new Date(at).toLocaleTimeString([],{hour:"numeric",minute:"2-digit"});
}

function avatar(cls="crew-avatar"){
  const node=el("span","",cls);
  node.setAttribute("aria-hidden","true");
  return node;
}
function leafMark(){
  const svg=document.createElementNS("http://www.w3.org/2000/svg","svg");
  svg.setAttribute("viewBox","0 0 24 24");
  leaf.forEach((d,i)=>{
    const path=document.createElementNS(svg.namespaceURI,"path");
    path.setAttribute("d",d);
    if(i)path.setAttribute("class","leaf");
    svg.append(path);
  });
  svg.setAttribute("aria-hidden","true");
  return svg;
}

export function createLayer(mount,actions={}){
  const band=el("div","","crew-band"), rail=el("div","","crew-rail"), row=el("ol","","crew-row");
  const flight=el("div","","crew-flight"), caption=el("p","","crew-caption");
  const access=el("strong","","crew-full"), summary=el("span");
  caption.append(access,summary);
  const ask=el("div","","crew-ask"), card=el("div","","crew-card");
  const voice=el("span","","crew-voice");
  const connection=el("p","","crew-connection");
  connection.setAttribute("role","status");
  rail.setAttribute("aria-hidden","true");flight.setAttribute("aria-hidden","true");
  voice.setAttribute("aria-live","polite");
  voice.setAttribute("aria-atomic","true");
  card.setAttribute("role","dialog");card.tabIndex=-1;card.hidden=true;ask.hidden=true;
  const askFace=avatar("crew-avatar crew-mini"), asker=el("strong"), quote=el("q"), moreQuestions=el("small");
  const replyButton=el("button","Reply","positive");
  replyButton.type="button";
  ask.append(askFace,asker,quote,moreQuestions,replyButton);
  const shut=el("button","×","crew-close"), body=el("div","","crew-scroll");
  shut.type="button";shut.setAttribute("aria-label","Close");
  shut.onclick=()=>close(true);
  card.append(shut,body);
  const destinations=el("div","","crew-destinations");
  band.append(rail,row,destinations,flight);
  mount.append(connection,band,caption,ask,card,voice);

  const nodes=new Map(), queued=[], centers=new Map(), forms=new Map(), names=new Map();
  let view=null, open=null, opener=null, announced=-1;

  function nameOf(w,showId=false){
    if(w.name==="Worker")return w.id;
    return showId||names.get(w.name)>1?w.id+" · "+w.name:w.name;
  }

  function node(id,lead=false){
    let n=nodes.get(id);
    if(n)return n;
    const item=el("li","","crew-node"+(lead?" crew-lead":""));
    const hit=el("button","","crew-hit"), face=avatar(), badge=el("span","","crew-badge");
    const text=el("span","","crew-text"), name=el("span","","crew-name"), who=el("span"), meta=el("span","","crew-meta");
    const status=el("span","","crew-line"), state=el("span","","crew-state"), chip=el("span","","crew-chip");
    const say=el("span","","crew-say"), full=el("span","! full","crew-full");
    hit.type="button"
    if(lead)face.append(leafMark());
    if(id!=="more")face.append(badge);
    name.append(who,meta);
    status.append(full,state,chip,say);
    const compact=el("span",lead?"Orchestrator":id==="more"?"More":id.startsWith("new:")?"New":id,"crew-id");
    text.append(name,compact,status);
    hit.append(face,text);item.append(hit);
    let messages=hit
    if(actions.code && /^w\d+$/.test(id)){
      hit.onclick=()=>actions.code(id)
      messages=el("button","","crew-messages")
      messages.type="button"
      messages.title="Messages from "+id
      messages.setAttribute("aria-label",messages.title)
      const icon=document.createElementNS("http://www.w3.org/2000/svg","svg")
      icon.setAttribute("viewBox","0 0 24 24")
      icon.setAttribute("aria-hidden","true")
      const path=document.createElementNS(icon.namespaceURI,"path")
      path.setAttribute("d","M4 4h16q1 0 1 2v10q0 2-2 2H9l-5 3v-3q-1 0-1-2V6q0-2 1-2ZM8 9h8m-8 4h5")
      icon.append(path)
      messages.append(icon)
      item.append(messages)
    }
    messages.setAttribute("aria-haspopup","dialog")
    messages.onclick=event=>open===id?close(true):show(id,{focus:event?.detail===0})
    item.dataset.id=id;
    n={item,hit,messages,face,badge,who,meta,state,chip,say,full}
    nodes.set(id,n);
    return n;
  }

  function fill(n,{name,meta,state,chip,say,full=false,fam,title}){
    set(n.who,name);
    set(n.meta,meta?" · "+meta:"");
    set(n.state,state);
    set(n.chip,chip);n.chip.hidden=!chip;
    set(n.say,say);
    n.full.hidden=!full;
    n.item.dataset.family=fam;
    n.hit.title=n.messages===n.hit?title:"Show code for "+title
    n.hit.setAttribute("aria-label",n.hit.title)
    n.messages.setAttribute("aria-expanded",String(open===n.item.dataset.id))
  }

  const dismissed=new WeakSet(), returned=new WeakSet(), departures=new Map(), exchanges=new Set();
  function onStage(w){
    return departures.has(w.id)||w.state==="starting"||w.state==="working"||
      w.state==="waiting"||
      w.state==="failed"&&!w.end.replay&&!dismissed.has(w.end);
  }
  const archived=w=>finals.has(w.state)&&!onStage(w);

  function failureControl(n,w){
    if(w.state!=="failed"){
      if(!n.dismiss)return;
      if(document.activeElement===n.dismiss)n.hit.focus({preventScroll:true});
      n.dismiss.remove();n.dismiss=null;
      return;
    }
    if(!n.dismiss){
      n.dismiss=el("button","×","crew-dismiss");
      n.dismiss.type="button";
      n.item.append(n.dismiss);
    }
    const end=w.end;
    n.dismiss.title="Dismiss failure for "+nameOf(w,true);
    n.dismiss.setAttribute("aria-label",n.dismiss.title);
    n.dismiss.onclick=()=>{
      if(w.end!==end)return;
      dismissed.add(end);
      if(open===w.id)close();
      render(view);
    };
  }

  function render(next){
    view=next;
    const {workers,starting=[],questions=[],lead={}}=next;
    mount.hidden=!workers.length&&!starting.length;
    if(mount.hidden){reset();return;}
    connection.hidden=!next.connection||next.connection==="live";
    set(connection,connection.hidden?"":next.connection==="disconnected"?"Workers disconnected":"Connecting to workers…");
    for(const w of workers)prepareReturn(w);
    const stage=workers.filter(onStage);
    const finishedCount=workers.filter(archived).length;
    names.clear();
    for(const w of stage)names.set(w.name,(names.get(w.name)||0)+1);
    // Reserve 76px for Orchestrator, then 36px and a 4px gap per worker.
    const width=band.clientWidth, columns=1+Math.max(1,Math.floor((width-10-76)/(36+4)));
    const peers=new Set();
    for(const p of exchanges){peers.add(p.from);peers.add(p.to);}
    const {shown,folded,hidden}=visible(stage,columns-1-starting.length,
      w=>peers.has(w.id)||w.id===open||nodes.get(w.id)?.item.contains(document.activeElement))
    const items=[];
    const head=node("lead",true);
    const leadState=lead.state==="working"?"working":"idle";
    head.item.dataset.state=leadState;
    head.badge.dataset.held=lead.held?String(lead.held):"";
    const results=finishedCount?finishedCount+" finished":"";
    const status=lead.held?lead.held+" held":leadState;
    fill(head,{name:"Orchestrator",meta:lead.model||"",state:!stage.length&&!starting.length&&results?status+" · "+results:status,chip:"",say:"",
      fam:"lead",title:["Orchestrator",lead.model,leadState,results,
        lead.held?lead.held+(lead.held===1?" message":" messages")+" held for the orchestrator":""].filter(Boolean).join(", ")});
    items.push(head.item);
    if(folded){
      const more=node("more");
      more.item.className="crew-node crew-more";
      set(more.face,"+"+folded);
      fill(more,{name:"More",meta:"",state:tally(hidden),chip:"",say:"",fam:"other",
        title:"+"+folded+" more, "+tally(hidden)+". Open the orchestrator to see them all."});
      more.hit.onclick=event=>{
        show("lead",{focus:event?.detail===0})
        opener=more.hit
      }
      items.push(more.item);
    }
    for(const w of shown){
      const n=node(w.id);
      n.item.dataset.state=w.state;
      n.face.dataset.mono=monogram(w.name==="Worker"?w.id.replace(/^w/,""):w.name);
      fill(n,{name:nameOf(w),meta:modelName(w.model),state:states[w.state],
        chip:w.progress?w.progress.join("/"):"",say:statusLine(w),full:w.full,fam:family(w.model),title:label(w,nameOf(w,true))});
      failureControl(n,w);
      items.push(n.item);
    }
    for(const s of starting){
      const n=node("new:"+s.id);
      n.item.classList.add("crew-ghost");
      n.item.dataset.state="starting";
      n.hit.disabled=true;
      fill(n,{name:"Starting",meta:"",state:"starting",chip:"",say:s.title,fam:"lead",title:"Starting a worker"+(s.title?": "+s.title:"")});
      items.push(n.item);
    }
    const keep=new Set(items);
    for(const [id,n] of nodes)if(!keep.has(n.item))nodes.delete(id);
    const focused=row.contains(document.activeElement);
    syncChildren(row,items);
    if(focused&&!row.contains(document.activeElement))head.hit.focus({preventScroll:true});
    mount.dataset.density=density(width,items.length-1);
    row.style.setProperty("--columns",Math.min(columns,items.length));
    items.forEach((item,i)=>item.classList.toggle("crew-joined",i%columns!==0));
    const full=stage.filter(w=>w.full).length;
    access.hidden=!full;
    set(access,full?"! full × "+full+" · ":"");
    set(summary,tally(stage));
    renderAsk(questions);
    layout();
    if(open)fillCard();
    for(const p of queued.splice(0))play(p)
  }

  function renderAsk(questions){
    const first=questions[0];
    ask.hidden=!first;
    if(!first){set(voice,"");return;}
    ask.dataset.family=family(first.model);
    askFace.dataset.mono=monogram(first.name);
    set(asker,nameOf(first)+" asks");
    set(quote,line(first.question.text,240));
    moreQuestions.hidden=questions.length<2;
    set(moreQuestions,moreQuestions.hidden?"":"+"+(questions.length-1)+" more");
    replyButton.onclick=()=>show(first.id,{reply:true});
    ask.title=first.question.text;
    const fresh=questions.filter(q=>q.question.seq>announced);
    if(fresh.length){
      announced=fresh.at(-1).question.seq;
      set(voice,fresh.map(q=>nameOf(q)+" asks #"+q.question.seq+": "+line(q.question.text,200)).join(" "));
    }
  }

  // Avatar centers along the stem, for the rail and for pulses.
  function layout(){
    centers.clear();
    const box=band.getBoundingClientRect();
    for(const [id,n] of nodes){
      if(!n.item.isConnected)continue;
      const r=n.face.getBoundingClientRect();
      centers.set(id,r.left+r.width/2-box.left);
    }
    const xs=[...centers.values()];
    const first=centers.get("lead")??0, last=Math.max(first,...xs);
    rail.style.left=first+"px";
    rail.style.width=Math.max(0,last-first)+"px";
  }

  function hueOf(id){
    if(id==="lead")return "lead";
    return nodes.get(id)?.item.dataset.family||"other";
  }

  const highlights=new Map(), lit=new WeakMap();
  function highlight(ms,finish){
    const timer=setTimeout(()=>{highlights.delete(timer);finish();},ms);
    highlights.set(timer,finish);
  }
  function arrive(id,cls,item=nodes.get(id)?.item){
    if(!item)return;
    item.classList.remove(cls);
    void item.offsetWidth;
    item.classList.add(cls);
    if(cls!=="is-lit"){highlight(700,()=>item.classList.remove(cls));return;}
    // An immediate answer can light the same two endpoints again.
    const clear=()=>{if(lit.get(item)===clear)item.classList.remove(cls);};
    lit.set(item,clear);
    highlight(LIT_MS,clear);
  }

  function seat(id){
    if(nodes.has(id))return id;
    const worker=view.workers.find(w=>w.id===id);
    if(!worker)return id;
    return onStage(worker)?"more":"lead";
  }

  // The roster can end an attempt a frame before the final message arrives.
  // Give them one return trip and keep the seat until that trip lands.
  function prepareReturn(w){
    const previous=departures.get(w.id);
    if(previous&&previous.end!==w.end){
      previous.exit?.cancel();
      departures.delete(w.id);
    }
    if(!w.end||w.end.replay||w.state==="failed"||returned.has(w.end))return;
    returned.add(w.end);
    // In Code there is no return pulse to wait for. Archive the worker now.
    if(!band.clientWidth)return
    const p=queued.findLast(p=>p.kind==="done"&&p.from===w.id);
    if(!p&&w.reply)return;
    const trip=p||{from:w.id,to:"lead",kind:"done",at:Date.now()};
    if(!p)queued.push(trip);
    trip.end=w.end;
    departures.set(w.id,trip);
  }

  function leave(trip,still){
    if(departures.get(trip.from)!==trip)return;
    const finish=()=>{
      if(departures.get(trip.from)!==trip)return;
      departures.delete(trip.from);
      render(view);
    };
    if(still||reduced()){finish();return;}
    const worker=nodes.get(trip.from);
    trip.exit=worker.item.animate([{opacity:1},{opacity:0,transform:"translateY(4px)"}],{duration:180,easing:"ease-in"});
    trip.exit.onfinish=finish;
  }

  // A finished worker has no seat. Use its Finished link, exposing a short
  // version beside the stage if the list is closed or scrolled out of view.
  function endpoint(id){
    const n=nodes.get(id);
    if(n)return {item:n.item,x:centers.get(id),y:n.item.offsetTop};
    const w=view.workers.find(w=>w.id===id);
    if(!w||!archived(w))return;
    let {go,face}=links.get(id)||{};
    const rect=face?.getBoundingClientRect(), scroll=body.getBoundingClientRect();
    if(!go?.isConnected||!rect.width||rect.top<scroll.top||rect.bottom>scroll.bottom){
      go=el("button","","crew-row-link");
      go.type="button";go.dataset.family=family(w.model);
      go.onclick=()=>show(id);
      face=avatar("crew-avatar crew-mini");face.dataset.mono=monogram(w.name);
      go.append(face,el("span","Finished · "+id));
      destinations.append(go);
      highlight(LIT_MS,()=>go.remove());
    }
    const box=flight.getBoundingClientRect(), r=face.getBoundingClientRect();
    const axis=parseFloat(getComputedStyle(band).getPropertyValue("--axis"));
    return {item:go,x:r.left+r.width/2-box.left,y:r.top+r.height/2-box.top-axis,finished:true};
  }

  function travel(from,to,p){
    const {kind,status}=p;
    const start=endpoint(from), end=endpoint(to);
    if(!start||!end||from===to||mount.hidden){leave(p,true);return;}
    const {x:x0,y:y0}=start, {x:x1,y:y1}=end;
    const still=reduced();
    if(exchanges.has(p)||still){
      arrive(from,"is-lit",start.item);arrive(to,"is-lit",end.item);
    }
    if(still){
      // A still highlight of the path and both ends replaces the moving pulse.
      if(y0!==y1){
        if(p.end)highlight(1400,()=>leave(p,true));
        return;
      }
      const span=el("span","","crew-span");
      span.dataset.from=p.from;span.dataset.to=p.to;span.dataset.kind=kind;
      span.dataset.family=hueOf(from==="lead"?to:from);
      span.style.marginTop=y0+"px";
      span.style.left=Math.min(x0,x1)+"px";span.style.width=Math.abs(x1-x0)+"px";
      flight.append(span);
      highlight(1400,()=>{span.remove();leave(p,true);});
      return;
    }
    const dot=el("span","","crew-pulse");
    dot.dataset.family=start.item.dataset.family;
    dot.dataset.kind=kind;
    dot.dataset.from=p.from;dot.dataset.to=p.to;
    const dir=x1>=x0?1:-1;
    dot.dataset.dir=dir===1?"out":"in";
    if(status)dot.dataset.status=status;
    // A compact stage scrolls. Its clipping edge must not hide a flight into the card.
    const box=start.finished||end.finished?flight.getBoundingClientRect():null;
    if(box)dot.classList.add("crew-to-list");
    dot.style.left=x0+(box?.left??0)+"px";
    dot.style.marginTop=y0+(box?.top??0)+"px";
    let distance=x1-x0;
    if(y0!==y1){
      // Rotate the pulse and its trail together when protected seats wrap to another row.
      dot.style.rotate=Math.atan2((y1-y0)*dir,(x1-x0)*dir)+"rad";
      distance=dir*Math.hypot(x1-x0,y1-y0);
    }
    flight.append(dot);
    const run=dot.animate([
      {transform:"translateX(0) scale(.6)",opacity:0},
      {transform:`translateX(${distance*.08}px) scale(1)`,opacity:1,offset:.08},
      {transform:`translateX(${distance*.92}px) scale(1)`,opacity:1,offset:.92},
      {transform:`translateX(${distance}px) scale(.6)`,opacity:0}
    ],{duration:Math.min(1500,460+Math.abs(distance)*1.3),easing:"cubic-bezier(.45,0,.25,1)"});
    run.onfinish=()=>{
      if(!dot.isConnected)return;
      dot.remove();arrive(to,"is-hit",end.item);leave(p,false);
    };
  }

  function play(p){
    // A hidden window catches up on state, not on traffic that is already over.
    if(!band.clientWidth||Date.now()-p.at>2500){exchanges.delete(p);leave(p,true);return;}
    if(p.kind==="done"&&p.status!=="failed"&&!p.end)return;
    if(p.kind==="wake"){arrive("lead",reduced()?"is-lit":"is-hit");return;}
    if(p.kind==="start"&&p.to!=="new"&&!p.arrive){arrive(p.to,reduced()?"is-lit":"is-hit");return;}
    if(exchanges.has(p)){
      // A worker_send call can precede the resumed worker's agent_start by several
      // frames. Wait for that seat instead of routing both ends to the Orchestrator.
      if(p.from==="lead"&&!nodes.has(p.to)){
        queued.push(p)
        return
      }
      const send=()=>{
        if(!exchanges.has(p))return;
        travel(p.from,p.to,p);
        highlight(LIT_MS,()=>{if(exchanges.delete(p)&&view)render(view);});
      };
      // The daemon records the message just before it starts a resumed worker.
      if(!nodes.has(p.to)&&open!=="lead")highlight(80,send);
      else send();
      return;
    }
    travel(p.kind==="question"?p.from:seat(p.from),p.to==="new"?"new:"+p.call:seat(p.to),p);
  }

  // --- The card that opens beside a worker or the lead.

  function section(title,...body){
    const part=el("section","","crew-part");
    part.append(el("h3",title),...body);
    return part;
  }
  // Keep the text people scroll and select attached while the rest of the card updates.
  const quotes=new WeakMap(), messages=new WeakMap();
  const history=el("ol","","crew-history");
  const historyPart=section("Messages",history);
  const emptyHistory=section("Messages",el("p","No messages yet.","crew-empty"));
  function quotePart(entry,title){
    if(!quotes.has(entry))quotes.set(entry,section(title,el("p",entry.text||"(no reply)","crew-quote")));
    return quotes.get(entry);
  }
  function message(entry,w){
    if(!messages.has(entry)){
      const item=el("li","","crew-msg"), head=el("span","","crew-msg-head");
      const label=el("span"), time=el("time");
      item.dataset.dir=entry.dir;
      head.append(label,time);
      item.append(head,el("p",entry.text||"(no text)"));
      messages.set(entry,{item,label,time});
    }
    const {item,label,time}=messages.get(entry);
    const who=entry.peer?(entry.dir==="in"?w.id+" → "+entry.peer:entry.peer+" → "+w.id):
      entry.dir==="in"?nameOf(w):entry.by==="you"?"You":"Orchestrator";
    const kind=entry.kind==="done"&&entry.status&&entry.status!=="idle"?entry.status[0].toUpperCase()+entry.status.slice(1):kinds[entry.kind]||entry.kind;
    set(label,who+" · "+kind+(entry.answered?" · answered":"")+(entry.failed?" · not delivered":""));
    set(time,ago(entry.at));
    return item;
  }
  function questionSection(worker,{seq,text}){
    const node=el("form","","crew-reply"), field=el("textarea"), send=el("button","Send reply","positive");
    const note=el("small"), discard=el("button","Discard draft");
    const part=section("Question #"+seq,el("p",text,"crew-quote"),node);
    const form={worker,part,field,closed:false};
    discard.type="button";discard.hidden=true;
    discard.onclick=()=>{forms.delete(seq);fillCard();};
    note.setAttribute("role","status");
    const problem=el("p","","crew-problem");
    problem.setAttribute("role","alert");problem.hidden=true;
    field.rows=2;field.maxLength=65536;
    send.type="submit";
    const sync=()=>{send.disabled=!field.value.trim()||node.dataset.busy==="true";};
    field.oninput=sync;sync();
    field.onkeydown=event=>{
      if(form.closed||composing(event))return;
      if(event.key==="Enter"&&!event.shiftKey){event.preventDefault();if(!event.repeat)node.requestSubmit();}
    };
    node.onsubmit=async event=>{
      event.preventDefault();
      const value=field.value.trim();
      if(!value||node.dataset.busy==="true")return;
      // An answer may already be in the model while the next frame is pending.
      if(!form.closed&&!view.workers.find(w=>w.id===worker)?.questions.has(seq)){fillCard();return;}
      node.dataset.busy="true";sync();problem.hidden=true;
      try{
        if(!form.closed)await actions.reply(worker,value,seq);
        else if(view.lead?.own){
          const detail={run:view.run,text:"About "+worker+"’s question #"+seq+"\n"+value}
          document.dispatchEvent(new CustomEvent("fern-note",{detail}))
          if(!detail.delivery)throw new Error("Try again when the chat is ready.")
          field.readOnly=discard.disabled=true
          form.update(view.workers.find(w=>w.id===worker))
          if(await detail.delivery==="removed")return
        }else{
          await navigator.clipboard.writeText(value);
          set(note,"Note copied.");
          return;
        }
        if(field.value.trim()===value)field.value="";
        if(form.closed&&!field.value&&forms.get(seq)===form){forms.delete(seq);fillCard();}
      }catch(reason){
        problem.textContent=String(reason?.message||reason||"Could not send the reply.");
        problem.hidden=false;
      }finally{
        delete node.dataset.busy
        field.readOnly=discard.disabled=false
        sync()
        if(form.closed&&forms.get(seq)===form)fillCard()
      }
    };
    node.append(field,send,note,problem,discard);
    form.update=w=>{
      const closed=!w.questions.has(seq);
      if(closed&&!form.closed&&node.contains(document.activeElement))card.focus({preventScroll:true});
      form.closed=closed;
      field.placeholder=closed?"Draft note":"Reply to "+nameOf(w);
      field.setAttribute("aria-label",field.placeholder+" about question #"+seq);
      if(!closed){
        set(note,"Goes straight to "+nameOf(w)+" as an answer to this question.");
        return;
      }
      node.classList.add("crew-draft");
      discard.hidden=false;
      const answered=w.history.some(entry=>entry.seq===seq&&entry.answered);
      set(note,answered?"Already answered. Your draft is still here.":"Question closed. Your draft is still here.");
      if(field.readOnly)set(note,"Waiting for confirmation. Check your follow-ups.")
      set(send,view.lead?.own?"Send note to orchestrator":"Copy note");
    };
    return form;
  }

  function dropEmptyForms(){
    for(const [seq,form] of forms)if(!form.field.value)forms.delete(seq);
  }

  function workerCard(w){
    const head=el("header");
    const face=avatar();face.dataset.mono=monogram(w.name);face.append(el("span","","crew-badge"));
    const names=el("div","","crew-who");
    const effort=w.effort&&w.effortSource?w.effort+" ("+w.effortSource+")":w.effort;
    names.append(el("strong",w.name==="Worker"?w.id:w.name),el("span",[modelName(w.model),effort,w.id].filter(Boolean).join(" · ")));
    const state=el("span",states[w.state],"crew-pill");
    head.append(face,names,state);
    const parts=[head];
    const facts=[];
    if(w.full)facts.push(el("span","! Full access","crew-full"));
    if(w.title)facts.push(el("span",w.title,"crew-task"));
    if(w.progress)facts.push(el("span",w.progress.join("/")+(w.step?" · "+w.step:""),"crew-chip"));
    if(Number.isFinite(w.cost))facts.push(el("span","Est. $"+w.cost.toFixed(w.cost>=.1?3:4),"crew-cost"));
    if(facts.length){const row=el("p","","crew-facts");row.append(...facts);parts.push(row);}
    if(w.say&&!finals.has(w.state)&&w.state!=="offline")parts.push(el("p",w.say,"crew-now"));
    for(const question of w.questions.values()){
      const {seq}=question;
      if(!forms.has(seq))forms.set(seq,questionSection(w.id,question));
    }
    for(const [seq,form] of forms){
      if(form.worker!==w.id)continue;
      if(!w.questions.has(seq)&&!form.field.value&&!form.closed){forms.delete(seq);continue;}
      form.update(w);
      parts.push(form.part);
    }
    if(w.reply)parts.push(quotePart(w.reply,w.reply.status==="failed"?"Failed":w.reply.status==="stopped"?"Stopped":"Final reply"));
    if(w.note&&w.note.seq!==w.reply?.seq)parts.push(quotePart(w.note,"Latest note"));
    syncChildren(history,w.history.map(entry=>message(entry,w)));
    parts.push(w.history.length?historyPart:emptyHistory);
    return parts;
  }

  const roster=el("ol","","crew-roster"), links=new Map();
  const rosterPart=section("Workers",roster);
  const finished=el("ol","","crew-roster crew-finished"), finishedPart=section("Finished",finished);
  const heldList=el("ol","","crew-history"), now=el("button","Send to the orchestrator now");
  now.type="button";
  now.onclick=()=>{if(!actions.flush?.())now.textContent="The orchestrator is busy. Sending when it can.";};
  const delivery="Questions and results bring all earlier notes with them. Notes alone go in batches every 30 seconds."
  const heldPart=section("Held for the orchestrator",heldList,el("small",delivery),now)
  function leadCard(){
    const {lead={},workers=[]}=view||{};
    const head=el("header");
    const face=avatar();face.append(leafMark());
    const names=el("div","","crew-who");
    names.append(el("strong","Orchestrator"),el("span",lead.model||"This chat"));
    head.append(face,names,el("span",lead.state==="working"?"working":"idle","crew-pill"));
    const parts=[head];
    const held=lead.waiting||[];
    if(held.length){
      heldList.replaceChildren(...held.map(m=>{
        const item=el("li","","crew-msg");item.dataset.dir="in";
        const w=view.workers.find(w=>w.id===m.from);
        const head=el("span",(w?nameOf(w):m.from)+" · "+(kinds[m.kind]||m.kind),"crew-msg-head");
        item.append(head,el("p",m.text));
        return item;
      }));
      parts.push(heldPart);
    }else if(lead.own)parts.push(el("p",delivery,"crew-now"))
    else parts.push(el("p","This run’s orchestrator works outside this chat. This chat shows worker messages without forwarding them.","crew-now"));
    const past=workers.filter(archived).sort((a,b)=>b.end.seq-a.end.seq);
    const current=workers.filter(w=>!archived(w));
    syncChildren(roster,current.map(workerLink));
    syncChildren(finished,past.map(workerLink));
    if(current.length)parts.push(rosterPart);
    if(past.length)parts.push(finishedPart);
    return parts;
  }

  function workerLink(w){
    if(!links.has(w.id)){
      const item=el("li"), go=el("button","","crew-row-link");
      const face=avatar("crew-avatar crew-mini"), name=el("span"), detail=el("small");
      go.type="button";go.onclick=()=>show(w.id,{focus:true});
      go.append(face,name,detail);item.append(go);
      links.set(w.id,{item,go,face,name,detail});
    }
    const {item,go,face,name,detail}=links.get(w.id);
    face.dataset.mono=monogram(w.name);
    go.dataset.family=family(w.model);go.dataset.state=w.state;
    set(name,nameOf(w,true));
    set(detail,[w.full&&"! full",modelName(w.model),states[w.state],w.progress?.join("/")].filter(Boolean).join(" · "));
    return item;
  }

  function fillCard(){
    if(!open)return;
    const w=view?.workers.find(x=>x.id===open);
    if(open!=="lead"&&!w){close();return;}
    const scroll=body.scrollTop;
    const focused=body.contains(document.activeElement);
    card.dataset.family=open==="lead"?"lead":family(w.model);
    card.dataset.state=open==="lead"?"":w.state;
    syncChildren(body,open==="lead"?leadCard():workerCard(w));
    card.setAttribute("aria-label",open==="lead"?"Orchestrator":nameOf(w));
    body.scrollTop=scroll;
    if(focused&&!body.contains(document.activeElement))card.focus({preventScroll:true});
    place();
  }

  function place(){
    if(!open)return;
    const x=centers.get(seat(open))??0;
    const width=mount.clientWidth, size=Math.min(400,width);
    const left=Math.max(0,Math.min(width-size,x-34));
    card.style.left=left+"px";
    card.style.setProperty("--point",Math.max(14,Math.min(size-14,x-left))+"px");
    const box=mount.getBoundingClientRect();
    const gap=10, height=card.offsetHeight, above=box.top-gap-height, below=box.bottom+gap;
    const limit=globalThis.innerHeight-height-gap;
    const side=above>=gap?"above":below<=limit?"below":"over";
    const top=side==="above"?above:side==="below"?below:Math.max(gap,Math.min(limit,box.top-height/2));
    card.dataset.side=side;
    card.style.top=top-box.top+"px";
  }

  function show(id,{reply=false,focus=true}={}){
    if(open!==id){dropEmptyForms();body.scrollTop=0;}
    opener=reply?replyButton:nodes.get(seat(id))?.messages||document.activeElement
    open=id;card.hidden=false;
    for(const [key,n] of nodes)n.messages.setAttribute("aria-expanded",String(key===id))
    fillCard();
    const first=forms.get(view.questions?.find(q=>q.id===id)?.question.seq);
    if(reply&&first){
      first.field.focus({preventScroll:true});
      first.part.scrollIntoView({block:"nearest"});
    }
    else if(focus)card.focus({preventScroll:true});
  }
  // `restore` returns focus to the worker, unless the person clicked somewhere else.
  function close(restore=false){
    if(!open)return;
    const inside=card.contains(document.activeElement);
    if(!opener?.isConnected||opener===replyButton&&view?.questions?.[0]?.id!==open)opener=nodes.get(seat(open))?.hit;
    open=null;dropEmptyForms();card.hidden=true;body.replaceChildren();
    history.replaceChildren();
    links.clear();roster.replaceChildren();finished.replaceChildren();heldList.replaceChildren();set(now,"Send to the orchestrator now");
    for(const n of nodes.values())n.messages.setAttribute("aria-expanded","false")
    if((restore||inside)&&opener?.isConnected)opener.focus({preventScroll:true});
  }

  // Escape stops the lead's turn elsewhere. While the card is open it closes the card first.
  document.addEventListener("keydown",event=>{
    delete mount.dataset.pointer;
    if(open&&event.key==="Escape"&&!composing(event)){event.preventDefault();event.stopImmediatePropagation();close(true);}
  },true);
  document.addEventListener("pointerdown",event=>{
    // Clicking the already focused worker can leave :focus-visible set through close().
    if(open||mount.contains(event.target))mount.dataset.pointer="";
    if(open&&!card.contains(event.target)&&!band.contains(event.target)&&!ask.contains(event.target))close();
  },true);
  new ResizeObserver(()=>{if(view)render(view);}).observe(mount);
  const size=new ResizeObserver(place);
  size.observe(card);size.observe(mount.parentNode);
  globalThis.addEventListener("resize",place);

  function pulse(p){
    // A fast start can return its worker ID before the placeholder gets a frame.
    if(p.kind==="start"&&p.to!=="new"&&!p.arrive){
      const seat=queued.find(q=>q.to==="new"&&q.call===p.call);
      if(seat){seat.to=p.to;seat.arrive=true;return;}
    }
    const trip={...p,at:Date.now()};
    const resume=p.from==="lead"&&p.kind!=="start"&&!nodes.has(p.to)
    if(p.to.startsWith("w")&&(p.from.startsWith("w")||resume))exchanges.add(trip)
    queued.push(trip);
  }
  function clearPulses(){
    queued.length=0;
    exchanges.clear();
    for(const trip of departures.values())trip.exit?.cancel();
    departures.clear();
    for(const [timer,finish] of highlights){clearTimeout(timer);finish();}
    highlights.clear();
    for(const animation of flight.getAnimations({subtree:true}))animation.cancel();
    flight.replaceChildren();
  }
  function reset(){
    close();forms.clear();view=null;clearPulses();announced=-1;set(voice,"");
    row.replaceChildren();centers.clear();nodes.clear();names.clear();
    mount.hidden=true;ask.hidden=true;
  }
  return {
    render,pulse,show,close,reset,clearPulses,
    get open(){return open;}
  };
}
