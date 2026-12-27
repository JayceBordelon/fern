import {leafToggle,mark} from "./marks.js"
import {effortNames,family,modelName} from "./crew.js"
import {renderMarkdown, copyCode} from "./markdown.js";
import {Stream} from "./stream.js";
import {cleanTerminal, formatOutput} from "./outputs.js";
import {toolIcon} from "./tool-icons.js";
import {bindEdit} from "./edits.js"
import {commandRow,grow} from "./command-row.js"

const el=(tag, value="", cls="")=>{
  const node=document.createElement(tag);
  node.textContent=value;
  node.className=cls;
  return node;
};
const $=id=>document.getElementById(id);
const compacting="This can take a minute or two.";
const stopLater="Stop waits for the compaction, so its summary is kept. Stop again to interrupt now.";
const phases={thinking:"Thinking",writing:"Writing",planning:"Planning",compacting:"Compacting context",retrying:"Retrying"};
const outcomes={inProgress:"Running",completed:"Succeeded",failed:"Failed",declined:"Declined",
  interrupted:"Interrupted",unknown:"No result reported"};
const operations={
  commandExecution:["Run command","Running command"],fileChange:["Edit files","Editing files"],
  webSearch:["Search web","Searching the web"],imageView:["View image","Viewing image"],
  openPage:["Open page","Opening page"],findInPage:["Search page","Searching page"],
  browser:["Browser","Using the browser"],computer:["Computer","Using the computer"],
  imageGeneration:["Generate image","Generating image"],contextCompaction:["Compact context","Compacting context"],
  collabAgentToolCall:["Agent","Coordinating agents"],
  enteredReviewMode:["Start review","Starting review"],exitedReviewMode:["End review","Ending review"],
  read:["Read file","Reading file"],write:["Write file","Writing file"],edit:["Edit file","Editing file"],
  grep:["Search files","Searching files"],glob:["Find files","Finding files"],list_dir:["List files","Listing files"],
  webfetch:["Fetch page","Fetching page"],tasks:["Tasks","Coordinating agents"]
};
const aliases={
  bash:"commandExecution",run_command:"commandExecution",view_file:"read",read_file:"read",
  grep_search:"grep",find_by_name:"glob",write_to_file:"write",replace_file_content:"edit",
  multi_replace_file_content:"edit",notebookedit:"edit",apply_patch:"edit",generate_image:"imageGeneration",
  websearch:"webSearch",search_web:"webSearch",web_search:"webSearch",
  read_url_content:"webfetch",web_fetch:"webfetch",
  agent:"collabAgentToolCall",task:"collabAgentToolCall",invoke_subagent:"collabAgentToolCall"
};
const places=/\b(?:(cua\b|computer)|browser|chrome|playwright|puppeteer|selenium)/i;
const join=(...parts)=>parts.filter(Boolean).join(" · ");

export function operation({kind,action:step,text="",target="",worker="",model=""}) {
  if(kind && Object.hasOwn(operations,kind)){
    // Codex reports an opened page as a kind of web search.
    const icon=step==="openPage" || step==="findInPage"?step:kind;
    const [label,verb]=operations[icon];
    const command=kind==="commandExecution"?text:"";
    if(kind==="fileChange")target ||= text.replace(/^Edited /,"");
    if(kind==="enteredReviewMode" || kind==="exitedReviewMode")target ||= text;
    const agent=kind==="collabAgentToolCall"?text.replace(/^Agent · /,""):"";
    const detail=agent?join(target||agent,worker,model):command||target;
    return {label,verb,detail,command,target,tool:agent||kind,icon};
  }
  const [prefix,suffix]=text.split(" · ");
  const mcp=text.match(/^mcp__(.+?)__(.+)$/);
  const server=mcp?.[1] || (kind==="mcpToolCall"?prefix:"");
  const name=mcp?.[2] || (server || kind==="dynamicToolCall"?suffix:prefix) || "Tool";
  const tool=kind==="dynamicToolCall"?name:text;
  const action=name.replaceAll("_"," ").trim() || "Tool";
  if(server.toLowerCase()==="fern")
    return {label:"Fern",detail:join(action,target,worker,model),verb:"Fern · "+action,tool,target,icon:"fern"};
  const place=places.exec((server+" "+name).replace(/[_-]+/g," "));
  if(place){
    const icon=place[1]?"computer":"browser", [label,verb]=operations[icon];
    return {label,verb,detail:join(action.replace(/^browser /,""),target),target,tool,icon};
  }
  const id=name.toLowerCase();
  const key=Object.hasOwn(aliases,id)?aliases[id]:id;
  const known=Object.hasOwn(operations,key)?operations[key]:null;
  const [label,verb]=known||[action,"Using "+action];
  const delegated=key==="collabAgentToolCall" || key==="tasks";
  const detail=(delegated?join(target,suffix,worker,model):target)||server||(!kind && suffix)||"";
  const command=key==="commandExecution"?target:"";
  return {label,verb,detail,command,target,tool:tool && tool!=="Tool"?tool:"Unspecified",icon:known?key:"tool"};
}
export function duration(ms) {
  const seconds=Math.floor(Math.max(ms,0)/1000);
  if(seconds<60)return seconds+"s";
  const minutes=Math.floor(seconds/60);
  return (minutes>=60 ? Math.floor(minutes/60)+"h " : "")+
    (minutes%60)+"m "+(seconds%60)+"s";
}
export function usageText(data) {
  const count=value=>Number.isSafeInteger(value)&&value>=0 ? value.toLocaleString() : null;
  const input=count(data?.input), output=count(data?.output);
  return [input && "↑ "+input,output && "↓ "+output].filter(Boolean).join("  ");
}
const set=(node,value)=>{if(node.textContent!==value)node.textContent=value;};
function preview(detail){
  const text=detail.replace(/\s+/g," ").trim();
  const chars=[...text];
  return chars.length<=56?text:chars.slice(0,32).join("")+"…"+chars.slice(-20).join("");
}
function showResult(row,waiting){
  const outcome=row.status!=="inProgress"?outcomes[row.status]:
    waiting?"Awaiting decision…":row.progress||outcomes.inProgress;
  set(row.result,outcome);
  row.title.setAttribute("aria-label",[row.label,row.detail.textContent,outcome].filter(Boolean).join(", "));
}
function source(row){
  const title=typeof row?.title==="string"?row.title.trim():"";
  let url="";
  try{
    const page=new URL(row.url);
    if(page.protocol==="https:" && !page.username && !page.password)url=page.href;
  }catch{ /* The title still names the source. */ }
  return {title,url};
}
function updateCall(call,item){
  // Completions can omit fields from the start event. Keep only display data.
  for(const key of ["kind","action","text","target","report","worker","model","error"]){
    if(typeof item[key]==="string" && item[key].trim())call[key]=item[key];
  }
  if(call.target===item.target)call.more=Number.isSafeInteger(item.more) && item.more>0?item.more:0;
  if(Number.isSafeInteger(item.durationMs) && item.durationMs>=0)call.durationMs=item.durationMs;
  if(Number.isSafeInteger(item.exitCode))call.exitCode=item.exitCode;
  if(Array.isArray(item.args))
    call.args=item.args.filter(row=>Array.isArray(row) && row.length===2 && row.every(text=>typeof text==="string" && text));
  if(Array.isArray(item.sources))call.sources=item.sources.map(source).filter(({title,url})=>title||url);
}
function showSources(field,sources){
  const key=JSON.stringify(sources);
  if(field.sources===key)return;
  field.sources=key;
  field.value.replaceChildren(...sources.map(({title,url})=>{
    if(!url)return el("div",title);
    // Chat asks before it opens a page. Keep the host in view beside its title.
    const link=actionButton(title||url,()=>document.dispatchEvent(new CustomEvent("fern-link",{detail:{href:url}})));
    link.className="fern-link";link.title=url;
    if(title)link.append(" ",el("small",new URL(url).host));
    return link;
  }));
}
function callDetails(row,{command,target,tool}){
  const {args=[],report,sources,worker,model,error,durationMs:ms,exitCode}=row.item;
  const elapsed=ms==null?row.elapsed:ms<1000?ms+" ms":ms<60000?ms/1000+"s":duration(ms);
  const extra=args.filter(([,value])=>value!==command);
  const listed=extra.some(([,value])=>value===target || value.startsWith(target+"\n"));
  const fields=[["Command",command],["Target",listed || target===command || target===tool?"":target],
    ...extra.map(([label,value])=>[label,value,"argument/"+label]),
    ["Result",report],["Sources",sources],["Agent",worker],["Model",model],["Error",error],
    ["Tool",tool],["Duration",elapsed],["Exit code",exitCode]];
  const current=new Set();
  let next=null;
  // Work backwards, so a late field lands in order without moving the others.
  for(const [label,value,key=label] of fields.reverse()){
    let field=row.fields.get(key);
    const empty=value==null || value.length===0;
    if(!field && empty)continue;
    if(!field){
      field={name:el("dt",label),value:el("dd")};
      row.fields.set(key,field);
      row.info.insertBefore(field.name,next);row.info.insertBefore(field.value,next);
    }
    current.add(key);next=field.name;
    field.name.hidden=field.value.hidden=empty;
    if(key==="Sources")showSources(field,value??[]);
    else set(field.value,String(value??""));
  }
  for(const [key,{name,value}] of row.fields)if(!current.has(key))name.hidden=value.hidden=true;
}
function disclosure(parent,cls){
  const node=el("details","",cls), title=el("summary");
  const body=el("div","","branches"), caption=el("span");
  const group={node,title,caption,body,manual:false};
  title.title=cls==="tools"?"Show or hide tool calls":"Show or hide plan";
  title.append(toolIcon(cls),caption,leafToggle())
  node.open=true;
  title.onclick=()=>{group.manual=true;};
  node.append(title,body);parent.append(node);
  return group;
}
function actionButton(label,click) {
  const button=el("button",label);
  button.type="button";button.onclick=click;
  return button;
}
function copyButton(value){
  let timer;
  const button=actionButton("Copy",async()=>{
    try{await copyCode(value());button.textContent="Copied";}
    catch{button.textContent="Copy failed";}
    clearTimeout(timer); timer=setTimeout(()=>{button.textContent="Copy";},1600);
  });
  button.setAttribute("aria-label","Copy response as Markdown");
  return button;
}

// How long drawing older turns may take from one frame, and how much is ready above the window.
const SLICE=8, AHEAD=3;
// How long after a key or a turn of the wheel the page can still move because of it.
const GESTURE=500;
export const imageCount=n=>n+(n===1?" image":" images");
// A turn with all its rows. A note between two turns belongs to the one before it.
function split(rows){
  const turns=[];
  for(const row of rows){
    if(row.type==="turn"||!turns.length)turns.push([]);
    turns.at(-1).push(row);
  }
  return turns;
}

// The same code draws a stored row and a live event. Playback never animates.
export class Timeline {
  constructor({formatError,restore,cause=()=>{},older=()=>{},stop=()=>{}}) {
    this.stop=stop;this.formatError=formatError;this.restore=restore;this.cause=cause;this.older=older;
    this.stream=this.streams();
    this.log=$("transcript");this.root=$("messages");
    // Only the user ends following. Layout moves the page too, and WebKit can go back to a position
    // that the page has already left.
    this.log.onscroll=()=>{
      const {scrollTop}=this.log, user=this.user()||!!this.focused, up=scrollTop<this.placed;
      if(scrollTop===this.placed)return;
      if(this.sticky&&!(user&&up))this.scroll();
      else if(!user&&this.left.has(scrollTop))this.place(this.at);
      // Shorter content pushed the reader to the end. The observer puts them back.
      else if(!user&&up&&this.below()<1)this.placed=scrollTop;
      else{this.settle();this.raised=up&&this.below()>=1;this.reach();}
    };
    const on=(node,type,act)=>node.addEventListener(type,act,{passive:true});
    const act=()=>this.act();
    on(this.log,"wheel",({deltaX,deltaY})=>{if(!this.sticky||deltaY<0&&-deltaY>Math.abs(deltaX))act();});
    on(this.log,"touchmove",act);
    on(document,"keydown",({key,target})=>{if(key==="Tab"||this.log.contains(target))act();});
    // A screen reader moves the focus without a key. The page scrolls in the same frame.
    on(this.log,"focusin",({target})=>{
      this.focused=target;
      requestAnimationFrame(()=>requestAnimationFrame(()=>{if(this.focused===target)this.focused=null;}));
    });
    // Only the scroll bar and the margins belong to the log itself.
    on(this.log,"pointerdown",({target})=>{this.held=target===this.log;});
    on(document,"pointerup",()=>{if(this.held){this.held=false;act();}});
    // The release of a scroll bar does not reach every page.
    on(document,"pointermove",({buttons})=>{if(!buttons)this.held=false;});
    on(document,"selectionchange",()=>this.select());
    $("latest").onclick=()=>{
      this.sticky=true;this.acting=null;this.held=false;
      this.scroll();$("message").focus({preventScroll:true});
    };
    this.observer=new ResizeObserver(()=>{
      this.scroll();
      // A reader whom shorter content pushed up goes back as soon as there is room again.
      if(!this.sticky&&!this.user()&&this.log.scrollTop<this.at){
        this.log.scrollTop=this.at;
        this.placed=this.log.scrollTop;
      }
    });
    this.observer.observe(this.log);
    this.observer.observe(this.root);
    this.observer.observe($("thinking"));
    on(this.root,"click",event=>{
      if(event.target.closest("summary")){
        this.sticky=false;
        requestAnimationFrame(()=>this.settle());
      }
    });
    this.clear();
  }
  // Find in page and a selection dragged past the edge scroll without any other event. The scroll can
  // arrive before `selectionchange`.
  select(){
    const now=getSelection(), ends=[now.anchorNode,now.anchorOffset,now.focusNode,now.focusOffset];
    if(ends.every((end,i)=>end===this.selected[i]))return;
    this.selected=ends;
    if(!now.isCollapsed&&this.log.contains(now.anchorNode))this.act();
  }
  // A stalled page reports the scroll late, but always before the callbacks of the next frame.
  act(){
    clearTimeout(this.acting);
    const mine=this.acting=setTimeout(()=>requestAnimationFrame(()=>{if(this.acting===mine)this.acting=null;}),GESTURE);
  }
  user(){this.select();return this.held||!!this.acting;}
  // New text must not pull against someone who is scrolling up.
  pulls(){return this.sticky&&!(this.user()&&(this.raised||this.log.scrollTop<this.placed));}
  below(){return this.log.scrollHeight-this.log.clientHeight-this.log.scrollTop;}
  place(top){
    this.log.scrollTop=top;
    this.placed=this.at=this.log.scrollTop;this.raised=false;
  }
  // The reader stays here, or follows if this is the end.
  settle(){
    this.placed=this.at=this.log.scrollTop;this.left.clear();
    this.sticky=this.below()<56;
    $("latest").hidden=this.sticky;
  }
  scroll(){
    clearTimeout(this.later);
    if(!this.sticky)return;
    // Whoever stops within reach of the end is followed again, also when no more text comes.
    if(!this.pulls()){this.later=setTimeout(()=>this.scroll(),GESTURE);return;}
    this.place(this.log.scrollHeight);
    $("latest").hidden=true;
  }
  streams(){return new Stream({paint:(id,value)=>this.paint(id,value)});}
  clear(){
    this.stream.clear();this.sticky=true;clearTimeout(this.later);
    clearTimeout(this.acting);this.acting=null;this.held=this.raised=false;this.focused=null;this.selected=[];this.left=new Set();
    // A screen reader hears what arrives, not what was already there.
    this.past=el("div","","past");this.past.setAttribute("aria-live","off");
    this.root.replaceChildren(this.past);
    cancelAnimationFrame(this.drawing);this.drawing=null;this.waitingTurns=[];this.more=this.asked=false;
    this.playback={target:null,items:new Map(),stream:this.streams(),turn:null,lastGroup:null,active:new Map(),start:0,playing:true};
    Object.assign(this,{target:this.root,items:new Map(),turn:null,lastGroup:null,active:new Map(),playing:false});
    this.sequence=0;this.early="";this.commands=new Map();
    this.state("");
  }
  // Show a stored conversation. The newest turns are there at once, the rest follows in slices.
  open(rows,more){
    this.clear();
    this.more=more;
    this.waitingTurns=split(rows);
    const last=this.waitingTurns.at(-1);
    const running=last?.[0].type==="turn"&&!last.some(row=>row.type==="done")?this.waitingTurns.pop():[];
    this.playing=true;
    for(const row of running)this.draw(row);
    this.playing=false;
    while(this.waitingTurns.length&&this.root.offsetHeight<this.log.clientHeight){
      const {length}=this.waitingTurns;
      this.pull(()=>this.waitingTurns.length===length);
    }
    this.scroll();
    this.reach();
  }
  // Older turns, for the space above the ones on screen.
  prepend(rows,more){
    this.waitingTurns.unshift(...split(rows));this.more=more;this.asked=false;
    this.reach();
  }
  // Ask for older turns before the reader gets to the top.
  reach(){
    if(this.waitingTurns.length)this.drawing??=requestAnimationFrame(()=>{
      const end=performance.now()+SLICE;
      this.drawing=null;
      this.pull(()=>performance.now()<end);
      this.reach();
    });
    else if(this.more&&!this.asked&&this.log.scrollTop<this.log.clientHeight*AHEAD){this.asked=true;this.older();}
  }
  // Draw turns off screen while `go` allows it, newest first, and put each complete one on top.
  pull(go){
    const {log,playback}=this, below=log.scrollHeight-log.scrollTop, ready=el("div");
    const live=Object.fromEntries(Object.keys(playback).map(name=>[name,this[name]]));
    Object.assign(this,playback);
    while(this.waitingTurns.length&&go()){
      const turn=this.waitingTurns.at(-1);
      this.target??=el("div");
      // A long turn takes several slices.
      do this.draw(turn.shift());while(turn.length&&go());
      if(turn.length)break;
      this.waitingTurns.pop();
      ready.prepend(...this.target.childNodes);
      this.target=null;this.items.clear();
    }
    for(const name of Object.keys(playback))playback[name]=this[name];
    Object.assign(this,live);
    if(!ready.firstChild)return;
    const outputs=ready.querySelectorAll(".printed pre");
    this.past.prepend(...ready.childNodes);
    for(const output of outputs)output.scrollTop=output.scrollHeight;
    // What the reader looks at stays where it is.
    if(this.pulls())this.scroll();
    else{this.left.add(log.scrollTop);this.place(log.scrollHeight-below);}
  }
  draw(row){
    switch(row.type){
      case "turn":{
        const own=row.from==="user", text=own?row.text||imageCount(row.images):"";
        if(own)this.put({id:"user-"+row.id,role:"user",text});
        this.begin(own?row.text:"",modelName(row.model),
          [effortNames[row.effort],({background:"after background work",command:"after your command"})[row.from]].filter(Boolean).join(" · "));
        this.start=performance.now()-Math.max(0,Date.now()-(row.at_ms??Date.now()));
        if(row.cause?.length)this.cause(this.turn.identity,row.cause);
        break;
      }
      case "said":
        if(row.from==="command"){
          this.lastGroup=null;
          this.target.append(el("div","Added the result of "+preview(row.text)+" to this reply.","turn-end"));
        }else this.put({id:"said-"+row.id,role:"user",text:row.text||imageCount(row.images)});break;
      case "item":this.put(row.item);break;
      case "delta":this.put({id:row.id,text:row.text,role:"assistant"},true);break;
      case "done":this.finish(row.status,row.message,row.ms);break;
      case "command":case "output":this.command(row);break;
      case "note":this.lastGroup=null;this.target.append(el("div",row.text,"turn-end"));break;
      default:this.update(row);
    }
  }
  // A command outlives the turn it started in. Its row can still wait for its place on the page.
  command(event){
    const known=this.commands.get(event.id);
    const row=known?.row??this.waitingTurns.flat().find(row=>row.type==="command"&&row.id===event.id);
    if(event.type==="output"){if(row)grow(row,event);}
    else if(row)Object.assign(row,event);
    else{
      const drawn={...commandRow(this.stop),row:event};
      this.commands.set(event.id,drawn);
      this.lastGroup=null;
      this.target.append(drawn.node);
      drawn.show(event);
    }
    known?.show(row);
  }
  state(phase,waiting=false,driver="",later=false){
    this.later=later;
    if(waiting!==this.waiting){
      for(const row of this.active.values())showResult(row,waiting);
    }
    this.phase=phase;this.waiting=waiting;this.driver=driver;
    this.root.setAttribute("aria-busy",String(!!phase));
    $("thinking").hidden=!phase;
    if(!phase){
      this.early="";this.quiet=null;
      clearInterval(this.timer);this.timer=null;
      return;
    }
    if(waiting)this.stream.flush();
    if(!this.timer){
      if(!this.turn)this.start=performance.now();
      // WebKit can suspend both frame callbacks and resize delivery in a covered window.
      this.timer=setInterval(()=>{this.tick();this.scroll();},250);
    }
    this.tick();
  }
  tick(){
    if(this.playing)return;
    this.stream.flushIfStalled();
    const turn=this.turn;
    const step=turn?turn.phase:this.early;
    const count=this.active.size, tool=this.active.values().next().value;
    const label=this.phase==="stop"?this.later?"Stopping once the context is compacted":"Stopping":this.waiting?"Waiting for your answer":
      this.phase==="replace"?"Restarting "+this.driver:
      step==="connecting"?"Connecting to "+this.driver:step==="retrying"?"Retrying":count?tool.verb+(count>1?" +"+(count-1):""):
      phases[step]||"Working";
    set($("operation"),label+"…");
    set($("elapsed"),duration(performance.now()-this.start));
    const why=this.phase==="stop"?this.later?stopLater:"":step==="compacting"?compacting:step==="retrying"?turn?turn.why:this.why:"";
    const quiet=this.quiet!=null&&this.phase==="turn"&&!this.waiting&&!count&&
      "No update from "+this.driver+" for "+duration(performance.now()-this.quiet);
    $("replace").hidden=!quiet;
    set($("metrics"),why||[quiet,turn?.steps,usageText(turn?.usage)].filter(Boolean).join(" · "));
    $("thinking").classList.toggle("waiting",this.waiting && this.phase!=="stop");
    $("escape").hidden=this.phase!=="turn"&&!this.later;
  }
  begin(prompt,model,effort){
    this.stream.clear();this.lastGroup=null;this.active.clear();
    const identity=el("div","","identity-line")
    identity.append(mark(family(model)),model)
    identity.title=this.driver;
    identity.append(el("span",effort));
    this.target.append(identity);
    this.turn={prefix:++this.sequence+"/",model,prompt,identity,answers:[],groups:[],phase:""};
    this.tick();
  }
  update(event){
    if(event.type==="quiet"){
      this.quiet=event.seconds?performance.now()-event.seconds*1000:null;
      this.tick();return;
    }
    if(!this.turn){
      // A client can report what it is doing before it accepts the message.
      if(event.type==="progress"&&!event.id){this.early=event.phase;this.why=event.detail;this.tick();}
      return;
    }
    if(event.type==="plan")this.plan(event.steps);
    if(event.type==="usage")this.turn.usage=event;
    if(event.type==="progress"){
      if(event.id){
        const row=this.active.get(event.id);
        if(row){row.progress=preview(event.detail);showResult(row,this.waiting);}
      }else{this.turn.phase=event.phase;this.turn.why=event.detail;}
    }
    this.tick();
  }
  plan(steps){
    const turn=this.turn;
    if(!turn.plan){
      turn.plan=disclosure(this.target,"plan");
      this.lastGroup=null;
    }
    const {node,caption,body,manual}=turn.plan;
    const completed=steps.filter(s=>s.status==="completed").length;
    turn.steps=steps.length?completed+"/"+steps.length+" steps":"";
    caption.textContent="Plan  ·  "+turn.steps;
    node.hidden=!steps.length;
    if(!manual)node.open=completed<steps.length;
    body.replaceChildren(...steps.map(({step,status})=>{
      const row=el("div",step,"step");row.dataset.status=status;
      row.setAttribute("aria-label",({pending:"Pending",completed:"Done",inProgress:"In progress"})[status]+", "+step);
      return row;
    }));
  }
  tool(row,item){
    if(!row.node){
      if(!this.lastGroup){
        const group=disclosure(this.target,"tools");
        group.sample=[];group.total=0;group.bad=0;group.done=0;this.lastGroup=group;this.turn?.groups.push(group);
      }
      row.group=this.lastGroup;row.group.total++;
      if(row.group.sample.length<3)row.group.sample.push(row);
      row.node=el("details","","tool");
      row.title=el("summary");
      row.title.title="Show or hide tool details";
      row.title.onclick=()=>{row.group.manual=true;};
      row.description=el("span");
      row.name=el("strong");row.detail=el("span","","preview");row.result=el("span","","result");
      row.description.append(row.name,row.detail);
      row.info=el("dl");row.fields=new Map();
      row.node.append(row.title,row.info);
      row.group.body.append(row.node);
      row.item={id:item.id};
      row.start=performance.now();
    }
    updateCall(row.item,item);
    const call=operation(row.item);
    const {label,detail,verb}=call;
    const group=row.group;
    if(row.icon!==call.icon){
      row.icon=call.icon;
      row.title.replaceChildren(toolIcon(call.icon),row.description,row.result);
    }
    if(row.label!==label){
      row.label=label;
      row.name.textContent=label;
    }
    set(row.detail,preview(detail)+(row.item.more?" +"+row.item.more:""));
    row.verb=verb;
    // A start that arrives late cannot reopen a call with a result.
    const settled=["completed","failed","declined"].includes(row.status);
    const reported=settled && item.status==="inProgress"?row.status:item.status;
    const status=reported || row.status || (this.turn?"inProgress":"unknown");
    const state=typeof status==="string" && Object.hasOwn(outcomes,status)?status:"unknown";
    const failed=value=>Number(value==="failed"||value==="declined"||value==="interrupted");
    group.bad+=failed(state)-failed(row.status);
    group.done+=Number(state==="completed")-Number(row.status==="completed");
    if(this.turn && !this.playing && row.status!==state && !matchMedia("(prefers-reduced-motion: reduce)").matches){
      const arriving=!row.status;
      const target=arriving?row.node:row.result;
      target.animate([{opacity:0,transform:arriving?"translateY(5px)":"translateY(2px)"},{opacity:1,transform:"none"}],
        {duration:arriving?230:175,easing:"cubic-bezier(.2,.75,.25,1)"});
    }
    if(this.turn && !this.playing && row.status==="inProgress" && state!=="inProgress"){
      const elapsed=performance.now()-row.start;
      if(elapsed>=1000)row.elapsed=duration(elapsed);
    }
    row.node.dataset.status=row.status=state;
    if(this.turn && state==="inProgress"){
      this.active.set(item.id,row);
      if(this.turn.phase==="retrying")this.turn.phase="";
    }else this.active.delete(item.id);
    showResult(row,this.waiting);
    callDetails(row,call);
    bindEdit(row,call)
    // The outer disclosure is what remains visible after a successful turn.
    // Keep its first examples in arrival order as arguments and results stream in.
    const {title,total,bad,sample}=group;
    const first=sample[0];
    const example=entry=>{
      const value=entry.detail.textContent;
      if(!value)return preview(entry.label);
      if(entry.icon==="webSearch"){
        const verb=entry.status==="completed"?"Searched the web for":"Web search";
        return verb+" “"+preview(operation(entry.item).detail)+"”"+(entry.item.more?" +"+entry.item.more:"");
      }
      if(entry.icon==="commandExecution")return (entry.status==="completed"?"Ran ":"Command · ")+value;
      return entry.label+" · "+value;
    };
    const examples=sample.map(entry=>{
      const words=[...example(entry)];
      const max=total===1?104:total===2?44:24;
      return words.length>max?words.slice(0,max-1).join("")+"…":words.join("");
    });
    const summary=(total>1?total+" calls · ":"")+examples.join("  ·  ")+
      (total>3?" +"+(total-3):"")+(bad?" · Check results":"");
    const icon=total===1?first.icon:"tools";
    if(group.icon!==icon){
      group.icon=icon
      title.replaceChildren(toolIcon(icon),group.caption,leafToggle())
    }
    if(total===1){
      title.onclick=()=>{group.manual=true;if(!group.node.open)first.node.open=true;};
    }else title.onclick=()=>{group.manual=true;};
    title.title=summary+" · Show or hide details";
    set(group.caption,total>1 && !bad ? total+" tool calls" : summary)
    title.classList.toggle("has-failure",bad>0);
    if(this.turn)this.tick();
  }
  put(item,append=false){
    const key=(this.turn?.prefix||"past/")+item.role+"/"+item.id;
    let row=this.items.get(key);
    if(!row){
      row={body:""};this.items.set(key,row);
      if(item.role!=="activity"){
        this.lastGroup=null;
        row.node=el("article","",item.role);
        row.node.setAttribute("aria-label",item.role==="user"?"You":this.turn?.model||"Fern");
        this.target.append(row.node);
        if(item.role==="assistant")this.turn?.answers.push(row);
      }
    }
    if(item.role==="activity"){this.tool(row,item);return;}
    row.body=(append?row.body:"")+(item.text||"");
    if(item.role==="user"){
      row.node.textContent=row.body;
      return;
    }
    if(this.turn && !this.turn.phase){
      this.turn.phase="writing";this.tick();
    }
    if(append)this.stream.append(key,item.text);
    else this.stream.replace(key,row.body);
  }
  paint(key,value){
    const row=this.items.get(key);
    try{
      renderMarkdown(row.node,cleanTerminal(value));
      if(!this.turn)formatOutput(row.node,value);
    }
    catch{
      row.node.textContent=value;
      if(!row.reported){row.reported=true;this.formatError();}
    }
  }
  finish(status,reason,ms=performance.now()-this.start){
    this.stream.flush(true);this.stream.clear();
    const turn=this.turn;
    if(!turn)return;
    const failed=status==="failed", stopped=status==="interrupted";
    for(const row of turn.answers)formatOutput(row.node,row.body);
    for(const row of this.active.values())
      this.tool(row,{id:row.item.id,status:stopped||failed?"interrupted":"unknown"});
    for(const group of turn.groups){
      if(!group.manual && !failed && !stopped && group.done===group.total)
        group.node.open=false;
    }
    const footer=el("div","","turn-end");
    const elapsed=ms<1000?"<1s":duration(ms);
    footer.dataset.status=status;
    const result=failed?"Failed after "+elapsed:stopped?"Stopped after "+elapsed:"Worked for "+elapsed;
    const metadata=el("span",[result,usageText(turn.usage)].filter(Boolean).join(" · "));
    metadata.title="↑ input tokens · ↓ output tokens";
    footer.append(metadata);
    if(turn.answers.length)footer.append(copyButton(()=>turn.answers.map(r=>r.body).join("\n\n")));
    if((failed||stopped)&&turn.prompt)footer.append(actionButton("Restore prompt",()=>this.restore(turn.prompt)));
    if(reason)footer.append(el("div",reason,"turn-error"));
    turn.identity.classList.add("settled");
    this.target.append(footer);
    for(const step of turn.plan?.body.children||[]){
      if(step.dataset.status==="inProgress")step.dataset.status="pending";
    }
    this.turn=null;this.lastGroup=null;
  }
  expand(){
    const entries=[...this.root.querySelectorAll("details")];
    const open=entries.some(node=>!node.open);
    for(const node of entries)node.open=open;
    if(this.turn)for(const group of [...this.turn.groups,this.turn.plan])if(group)group.manual=true;
  }
}
