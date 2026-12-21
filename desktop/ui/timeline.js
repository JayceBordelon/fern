import {renderMarkdown, copyCode} from "./markdown.js";
import {Stream} from "./stream.js";
import {cleanTerminal, formatOutput} from "./outputs.js";
import {toolIcon} from "./tool-icons.js";

const el=(tag, value="", cls="")=>{
  const node=document.createElement(tag);
  node.textContent=value;
  node.className=cls;
  return node;
};
const $=id=>document.getElementById(id);
const phases={thinking:"Thinking",writing:"Writing",planning:"Planning",compacting:"Compacting context",retrying:"Retrying"};
const outcomes={inProgress:"Running",completed:"Succeeded",failed:"Failed",declined:"Declined",
  interrupted:"Interrupted",unknown:"No result reported"};
const operations={
  commandExecution:["Run command","Running command"],fileChange:["Edit files","Editing files"],
  webSearch:["Search web","Searching the web"],imageView:["View image","Viewing image"],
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
  multi_replace_file_content:"edit",websearch:"webSearch",search_web:"webSearch"
};

export function operation({kind,text="",target=""}) {
  if(kind && Object.hasOwn(operations,kind)){
    const [label,verb]=operations[kind];
    const command=kind==="commandExecution"?text:"";
    if(kind==="fileChange")target ||= text.replace(/^Edited /,"");
    if(kind==="enteredReviewMode" || kind==="exitedReviewMode")target ||= text;
    const agent=kind==="collabAgentToolCall"?text.replace(/^Agent · /,""):"";
    return {label,verb,detail:command||target||agent,command,target,tool:agent||kind,icon:kind};
  }
  const [prefix,suffix]=text.split(" · ");
  const mcp=text.match(/^mcp__(.+?)__(.+)$/);
  const server=mcp?.[1] || (kind==="mcpToolCall"?prefix:"");
  const name=mcp?.[2] || (server || kind==="dynamicToolCall"?suffix:prefix) || "Tool";
  const tool=kind==="dynamicToolCall"?name:text;
  const action=name.replaceAll("_"," ").trim() || "Tool";
  if(server.toLowerCase()==="garden")
    return {label:"Garden",detail:action,verb:"Garden · "+action,tool,target,icon:"garden"};
  const id=name.toLowerCase();
  const key=Object.hasOwn(aliases,id)?aliases[id]:id;
  const known=Object.hasOwn(operations,key)?operations[key]:null;
  const [label,verb]=known||[action,"Using "+action];
  const detail=target||server||(!kind && suffix)||"";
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
  const outcome=waiting && row.status==="inProgress"?"Awaiting decision…":outcomes[row.status];
  set(row.result,outcome);
  row.title.setAttribute("aria-label",[row.label,row.detail.textContent,outcome].filter(Boolean).join(", "));
}
function updateCall(call,item){
  // Completions can omit fields from the start event. Keep only display data.
  for(const key of ["kind","text","target"]){
    if(typeof item[key]==="string" && item[key].trim())call[key]=item[key];
  }
  if(Number.isSafeInteger(item.durationMs) && item.durationMs>=0)call.durationMs=item.durationMs;
  if(Number.isSafeInteger(item.exitCode))call.exitCode=item.exitCode;
}
function callDetails(row,{command,target,tool}){
  const {durationMs:ms,exitCode}=row.item;
  const elapsed=ms==null?row.elapsed:ms<1000?ms+" ms":ms<60000?ms/1000+"s":duration(ms);
  const fields={Command:command,Target:target!==command && target!==tool?target:"",Tool:tool,
    Duration:elapsed,"Exit code":exitCode};
  for(const [label,value] of Object.entries(fields)){
    let field=row.fields.get(label);
    const empty=value==null || value==="";
    if(!field && empty)continue;
    if(!field){
      field={name:el("dt",label),value:el("dd")};
      row.fields.set(label,field);
      row.info.append(field.name,field.value);
    }
    field.name.hidden=field.value.hidden=empty;
    set(field.value,String(value??""));
  }
}
function disclosure(parent,cls){
  const node=el("details","",cls), title=el("summary");
  const body=el("div","","branches"), caption=el("span");
  const group={node,title,caption,body,manual:false};
  title.title=cls==="tools"?"Show or hide tool calls":"Show or hide plan";
  title.append(toolIcon(cls),caption);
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

// One conversation at a time. Playback never reanimates a resumed transcript.
export class Timeline {
  constructor({formatError,restore}) {
    this.formatError=formatError;this.restore=restore;
    this.items=new Map();
    this.stream=new Stream({paint:(id,value)=>this.paint(id,value)});
    this.log=$("transcript");this.root=$("messages");
    this.sticky=true;
    this.log.onscroll=()=>{
      // A queued scroll from following the stream can arrive after more text has landed.
      if(this.sticky && this.log.scrollTop===this.followedTop)return;
      this.sticky=this.log.scrollHeight-this.log.clientHeight-this.log.scrollTop<56;
      $("latest").hidden=this.sticky;
    };
    $("latest").onclick=()=>{this.sticky=true;this.scroll();$("message").focus({preventScroll:true});};
    this.observer=new ResizeObserver(()=>this.scroll());
    this.observer.observe(this.log);
    this.observer.observe(this.root);
    this.observer.observe($("thinking"));
    this.root.addEventListener?.("click",event=>{
      if(event.target.closest("summary")){
        this.sticky=false;
        requestAnimationFrame(()=>this.log.onscroll());
      }
    });
    this.clear();
  }
  scroll(){
    if(this.sticky){
      this.log.scrollTop=this.log.scrollHeight;
      this.followedTop=this.log.scrollTop;
      $("latest").hidden=true;
    }
  }
  clear(){
    this.stream.clear();this.items.clear();
    this.root.replaceChildren();this.sticky=true;
    this.turn=null;this.lastGroup=null;this.sequence=0;this.active=new Map();
    this.state("");
  }
  state(phase,waiting=false,driver=""){
    if(waiting!==this.waiting){
      for(const row of this.active.values())showResult(row,waiting);
    }
    this.phase=phase;this.waiting=waiting;this.driver=driver;
    this.root.setAttribute("aria-busy",String(!!phase));
    $("thinking").hidden=!phase;
    if(!phase){
      clearInterval(this.timer);this.timer=null;
      return;
    }
    if(waiting)this.stream.flush();
    if(!this.timer){
      this.start=performance.now();
      // WebKit can suspend both frame callbacks and resize delivery in a covered window.
      this.timer=setInterval(()=>{this.tick();this.scroll();},250);
    }
    this.tick();
  }
  tick(){
    this.stream.flushIfStalled();
    const turn=this.turn;
    const count=this.active.size, tool=this.active.values().next().value;
    const label=this.phase==="stop"?"Stopping":this.waiting?"Waiting for your answer":
      this.phase==="opening"?"Connecting to "+this.driver:
      turn?.phase==="retrying"?"Retrying":count?tool.verb+(count>1?" +"+(count-1):""):
      phases[turn?.phase]||"Working";
    set($("operation"),label+"…");
    set($("elapsed"),duration(performance.now()-this.start));
    set($("metrics"),[turn?.steps,usageText(turn?.usage)].filter(Boolean).join(" · "));
    $("thinking").classList.toggle("waiting",this.waiting && this.phase!=="stop");
    $("escape").hidden=this.phase==="stop"||this.waiting;
  }
  begin(prompt,model,effort){
    this.stream.clear();this.lastGroup=null;this.active.clear();
    const identity=el("div",model,"identity-line");
    identity.title=this.driver;
    identity.append(el("span",effort));
    this.root.append(identity);
    this.turn={prefix:++this.sequence+"/",model,prompt,identity,answers:[],groups:[],phase:""};
    this.tick();
  }
  update(event){
    if(!this.turn)return;
    if(event.type==="plan")this.plan(event.steps);
    if(event.type==="usage")this.turn.usage=event;
    if(event.type==="progress")this.turn.phase=event.phase;
    this.tick();
  }
  plan(steps){
    const turn=this.turn;
    if(!turn.plan){
      turn.plan=disclosure(this.root,"plan");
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
        const group=disclosure(this.root,"tools");
        group.names=new Map();group.total=0;group.bad=0;group.done=0;this.lastGroup=group;this.turn?.groups.push(group);
      }
      row.group=this.lastGroup;row.group.total++;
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
      const previous=group.names.get(row.label);
      if(previous===1)group.names.delete(row.label);
      else if(previous)group.names.set(row.label,previous-1);
      group.names.set(label,(group.names.get(label)||0)+1);
      row.label=label;
      row.name.textContent=label;
    }
    set(row.detail,preview(detail));
    row.verb=verb;
    const status=item.status || row.status || (this.turn?"inProgress":"unknown");
    const state=typeof status==="string" && Object.hasOwn(outcomes,status)?status:"unknown";
    const failed=value=>Number(value==="failed"||value==="declined"||value==="interrupted");
    group.bad+=failed(state)-failed(row.status);
    group.done+=Number(state==="completed")-Number(row.status==="completed");
    if(this.turn && row.status!==state && !matchMedia("(prefers-reduced-motion: reduce)").matches){
      const arriving=!row.status;
      const target=arriving?row.node:row.result;
      target.animate([{opacity:0,transform:arriving?"translateY(5px)":"translateY(2px)"},{opacity:1,transform:"none"}],
        {duration:arriving?230:175,easing:"cubic-bezier(.2,.75,.25,1)"});
    }
    if(this.turn && row.status==="inProgress" && state!=="inProgress"){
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
    const {title,total,bad,names}=group;
    const sample=[];
    for(const key of names.keys()){
      if(sample.length===3)break;
      sample.push(key.length>24?key.slice(0,23)+"…":key);
    }
    const summary=total+(total===1?" tool call":" tool calls")+" · "+sample.join(", ")+
      (names.size>3?" +"+(names.size-3):"")+(bad?" · Check results":"");
    set(group.caption,summary);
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
        this.root.append(row.node);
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
  finish(status){
    this.stream.flush();this.stream.clear();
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
    const ms=performance.now()-this.start;
    const elapsed=ms<1000?"<1s":duration(ms);
    footer.dataset.status=status;
    const result=failed?"Failed after "+elapsed:stopped?"Stopped after "+elapsed:"Worked for "+elapsed;
    const metadata=el("span",[result,usageText(turn.usage)].filter(Boolean).join(" · "));
    metadata.title="↑ input tokens · ↓ output tokens";
    footer.append(metadata);
    if(turn.answers.length)footer.append(copyButton(()=>turn.answers.map(r=>r.body).join("\n\n")));
    if(failed||stopped)footer.append(actionButton("Restore prompt",()=>this.restore(turn.prompt)));
    turn.identity.classList.add("settled");
    this.root.append(footer);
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
