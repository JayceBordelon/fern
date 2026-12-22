// The run's lead and workers as the live layer shows them. Pure state: no DOM and no
// timers. Each input returns the traffic it implies, so the view can show it travel.
const MAX_TEXT=8000, MAX_HISTORY=60;
const finals=new Set(["done","failed","stopped"]);
const kinds=new Set(["note","question","answer","done"]);
const ended={idle:"done",failed:"failed",stopped:"stopped"};
const roles={implementer:"Coder","implementer-hard":"Coder",explore:"Explorer",
  "quick-lookup":"Librarian","long-horizon":"Planner"};

const unsafe=/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;
const cut=(text,max)=>text.length<=max?text:text.slice(0,max).replace(/[\ud800-\udbff]$/,"");
const safeText=value=>typeof value==="string"?value.replace(unsafe," "):"";
export const clean=(value,max=MAX_TEXT)=>cut(safeText(value).trim(),max);
export const line=(value,max=160)=>cut(clean(value,max*4).replace(/\s+/g," "),max);
// A call's argument is clipped for display, so compare the start of two texts.
const same=(a,b)=>line(a,240)===line(b,240);

export function modelName(model){
  const id=line(model,64);
  if(!id)return "";
  return id.replace(/^(?:agy:)?claude-(\w+)-(\d+)(?:-(\d+))?$/,(_,name,major,minor)=>name+" "+major+(minor?"."+minor:""))
    .replace(/^gpt-([\d.]+)-(\w+)$/,"$2 $1")
    .replace(/^gemini-\d+-/,"")
    .replace(/^./,c=>c.toUpperCase());
}

// Workers share a color when their models share a family.
export function family(model){
  const id=line(model,64).toLowerCase().replace(/^agy:/,"");
  const claude=/^(?:claude-)?(opus|sonnet|haiku|fable)\b/.exec(id);
  if(claude)return claude[1];
  if(/^(?:gpt|codex|astra)\b|^o\d/.test(id))return "gpt";
  if(id.startsWith("gemini"))return "gemini";
  return "other";
}

function roleName(item,previous){
  const key=line(item.specialist||item.role,48).toLowerCase();
  if(!key)return previous;
  return Object.hasOwn(roles,key)?roles[key]:key[0].toUpperCase()+key.slice(1);
}

// Fern's tools as each client reports them: Claude and Antigravity by full name, Codex by server.
export function fernTool(item){
  const text=typeof item?.text==="string"?item.text:"";
  const tool=/^mcp__fern__(\w+)$/.exec(text)?.[1] ?? (item.kind==="mcpToolCall"?/^fern · (\w+)$/.exec(text)?.[1]:null);
  return tool==="worker_send"||tool==="worker_start"?tool:null;
}

function argument(item,label){
  const row=Array.isArray(item.args)?item.args.find(pair=>Array.isArray(pair)&&pair[0]===label):null;
  return typeof row?.[1]==="string"?row[1]:"";
}

function resetSignals(w){
  Object.assign(w,{reason:"",say:"",step:"",progress:null});
}

function beginAttempt(w){
  resetSignals(w);
  w.questions.clear();w.peerQuestion=null;
  w.state="working";w.reply=null;w.end=null;
}

// The roster end and its final reply describe the same attempt, even on separate frames.
function finishAttempt(w,state,seq,replay,initialRoster){
  // New failures in a reconnect snapshot still need attention, without replaying traffic.
  if(!w.end||w.reply)w.end={seq,replay:replay&&(initialRoster||state!=="failed")}
  w.state=state;w.reason="";
  w.questions.clear();w.peerQuestion=null;
}

export class Crew {
  constructor(run=""){
    this.run=run;
    this.workers=new Map();
    this.starting=new Map();
    this.calls=new Map();
    this.finished=new Set();
    this.received=-1;
    this.sent=-1;
    this.after=-1;
    this.joined=0;
    this.subagents=0;
  }

  // Fern workers keep their id. Other agents, such as Claude subagents, get s1, s2, ... as they join.
  worker(id){
    let w=this.workers.get(id);
    if(!w){
      const number=/^w(\d{1,9})$/.exec(id);
      w={id,alias:/^w\d+$/.test(id)?id:"s"+(++this.subagents),name:"Worker",title:"",model:"",effort:"",full:false,state:null,say:"",reason:"",
        step:"",progress:null,cost:null,unpriced:false,questions:new Map(),peerQuestion:null,note:null,reply:null,end:null,
        get question(){return this.questions.values().next().value??null;},
        history:[],seq:-1,changed:0,order:number?Number(number[1]):1e9+this.joined++};
      this.workers.set(id,w);
    }
    return w;
  }

  // One roster row from the daemon: agent, event, milestone, worker_state or speech.
  row(row,{now=Date.now(),replay=false,initialRoster=true}={}){
    const [kind,item]=Object.entries(row||{})[0]||[];
    if(!item||item.run_id!==this.run)return null;
    const id=line(item.agent_id,64);
    if(!id||id==="main")return null;
    if(kind==="event"&&Number.isSafeInteger(item.seq)){
      if(item.seq<=this.after)return null;
      this.after=item.seq;
    }
    const time=Number.isFinite(item.ts_ms)?item.ts_ms:now;
    if(kind==="agent"){
      const w=this.worker(id);
      w.name=roleName(item,w.name);
      for(const field of ["model","effort","title"])if(item[field]!=null)w[field]=line(item[field],field==="title"?200:64);
      if(Object.hasOwn(item,"effort_source"))w.effortSource=["default","explicit","climbed"].includes(item.effort_source)?item.effort_source:"";
      if(Object.hasOwn(item,"access"))w.full=item.access==="full";
      return {id};
    }
    if(kind==="event"){
      const w=this.worker(id), seq=Number.isSafeInteger(item.seq)?item.seq:w.seq;
      if(item.kind==="usage"){
        const usd=item.estimated_usd;
        if(!Number.isFinite(usd)||usd<0)w.unpriced=true;
        w.cost=w.unpriced?null:(w.cost??0)+usd;
        return {id};
      }
      // A queued resume can have an end and start with no final message between them.
      // When mail ran ahead, keep newer questions and results but drop the old turn's signals.
      if(seq<w.seq){
        if(item.kind!=="agent_start"&&item.kind!=="agent_end")return null;
        for(const key of w.questions.keys())if(key<seq)w.questions.delete(key);
        if(item.kind==="agent_start"){
          resetSignals(w);
          w.changed=Math.max(w.changed,time);
        }
        if(!w.question&&w.state==="waiting")w.state="working";
        return {id};
      }
      w.seq=seq;w.changed=time;
      if(item.kind==="agent_start"){
        // A resume already has a message from its sender.
        const first=!w.end
        beginAttempt(w);
        return {id,started:first}
      }
      if(item.kind==="agent_end"){
        if(!finals.has(w.state))finishAttempt(w,item.ok===false||item.ok===0?"failed":"done",seq,replay,initialRoster)
        return {id};
      }
      return null;
    }
    const w=this.workers.get(id);
    if(!w)return null;
    if(kind==="milestone"){
      const {done,total}=item;
      w.step=line(item.label);
      w.progress=Number.isSafeInteger(done)&&done>=0&&Number.isSafeInteger(total)&&total>0&&done<=total?[done,total]:null;
      return {id};
    }
    if(!["working","waiting"].includes(w.state)||time<w.changed)return null;
    if(kind==="worker_state"&&["waiting","working"].includes(item.state)){
      if(w.question)return null;
      w.state=item.state;w.changed=time;
      w.reason=item.state==="waiting"?line(item.reason):"";
      return {id};
    }
    if(kind==="speech"&&line(item.text)){
      w.say=line(item.text);
      return {id};
    }
    return null;
  }

  remember(w,entry){
    if(entry.seq!=null&&w.history.some(row=>row.seq===entry.seq))return false;
    // The same send can show up as the lead's call and again as the daemon's message.
    const twin=entry.seq!=null&&!entry.by&&!entry.peer&&entry.to!=="*"&&
      w.history.find(row=>row.seq==null&&row.dir===entry.dir&&same(row.text,entry.text));
    if(twin){twin.seq=entry.seq;return false;}
    w.history.push(entry);
    w.history.sort((a,b)=>(a.at-b.at)||((a.seq??Infinity)-(b.seq??Infinity)));
    if(w.history.length>MAX_HISTORY)w.history.splice(0,w.history.length-MAX_HISTORY);
    return true;
  }

  answered(w,re,at){
    const asked=w.history.find(row=>row.seq===re&&row.kind==="question");
    if(asked)asked.answered=true;
    if(w.peerQuestion===re)w.peerQuestion=null;
    else if(!w.questions.delete(re))return;
    w.changed=Math.max(w.changed,at);
    if(!w.question&&w.state==="waiting")w.state="working";
  }

  // One protocol v1 message. Replayed history changes state but never travels.
  message(msg,{replay=false,initialRoster=true,now=Date.now()}={}){
    if(!msg||!Number.isSafeInteger(msg.seq)||!kinds.has(msg.kind))return [];
    if(msg.from!=="lead"&&!/^w\d{1,9}$/.test(msg.from)||msg.kind==="done"&&!Object.hasOwn(ended,msg.status))return [];
    // The inbox still delivers peer copies to the Orchestrator. Only the original travels.
    if(msg.to==="lead"&&msg.copy_of!=null)return [];
    const peer=msg.from!=="lead"&&msg.to!=="lead";
    if(peer&&(!/^w\d{1,9}$/.test(msg.to)||msg.from===msg.to||msg.kind==="done"))return [];
    const cursor=msg.to==="lead"?"received":"sent";
    if(msg.seq<=this[cursor])return [];
    this[cursor]=msg.seq;
    const at=Number.isFinite(msg.ts_ms)?msg.ts_ms:now;
    const text=msg.kind==="question"?safeText(msg.text):clean(msg.text);
    const entry={seq:msg.seq,at,kind:msg.kind,text,re:msg.re??null,status:msg.status??null};
    if(peer){
      const from=this.worker(msg.from), to=this.worker(msg.to);
      this.remember(from,{...entry,dir:"in",peer:to.id});
      this.remember(to,{...entry,dir:"out",peer:from.id});
      // A peer question can put the sender into waiting without opening Reply.
      if(msg.kind==="question")from.peerQuestion=msg.seq;
      if(msg.kind==="answer"&&msg.re!=null){
        this.answered(to,msg.re,at);
        this.answered(from,msg.re,at);
      }
      return replay?[]:[{from:from.id,to:to.id,kind:msg.kind}];
    }
    if(msg.from==="lead"){
      if(msg.kind==="answer"&&msg.by==="user")entry.by="you";
      const targets=msg.to==="*"?msg.recipients:[msg.to];
      if(!Array.isArray(targets))return [];
      const pulses=[];
      for(const id of new Set(targets)){
        if(typeof id!=="string"||!/^w\d{1,9}$/.test(id))continue;
        const w=this.worker(id);
        const added=this.remember(w,{...entry,dir:"out",to:msg.to});
        if(msg.re!=null)this.answered(w,msg.re,at);
        if(!replay&&added)pulses.push({from:"lead",to:id,kind:msg.kind});
      }
      return pulses;
    }
    const w=this.worker(msg.from);
    this.remember(w,{...entry,dir:"in"});
    if(msg.seq>=w.seq){
      w.seq=msg.seq;
      // Status signals have no sequence. Compare state changes on the daemon clock.
      // A note on its own says nothing about whether the worker is still waiting.
      if(msg.kind==="question"||msg.kind==="done")w.changed=Math.max(w.changed,at);
      // The mailbox can pass the roster. A message newer than a final result belongs
      // to the next attempt even if its agent_start is still in the other stream.
      if(msg.kind!=="done"&&msg.escalated_from==null&&finals.has(w.state))beginAttempt(w);
      if(msg.kind==="question"){
        if(msg.escalated_from===w.peerQuestion)w.peerQuestion=null;
        w.questions.set(msg.seq,{seq:msg.seq,text,at});
        if(!w.end)w.state="waiting";
        w.reason="";
      }else if(msg.kind==="done"){
        finishAttempt(w,ended[msg.status],msg.seq,replay,initialRoster)
        w.reply={seq:msg.seq,text,status:msg.status||"idle",at};
      }else{
        w.note={seq:msg.seq,text,at};
        w.state??="working";
      }
    }
    return replay?[]:[{from:w.id,to:"lead",kind:msg.kind,status:msg.status??null}];
  }

  // The lead's own worker_start and worker_send calls, as the chat reports them.
  call(item,now=Date.now()){
    const tool=fernTool(item);
    if(!tool||typeof item.id!=="string"||this.finished.has(item.id))return [];
    const call=this.calls.get(item.id)??{tool,sent:false,worker:"",text:"",re:null,status:"inProgress"};
    if(typeof item.worker==="string"&&item.worker)call.worker=line(item.worker,16);
    const text=clean(argument(item,"Message")||argument(item,"Title")||item.target||"");
    if(text)call.text=text;
    const re=Number(argument(item,"Re"));
    if(argument(item,"Re")&&Number.isSafeInteger(re))call.re=re;
    const before=call.status;
    if(typeof item.status==="string")call.status=item.status;
    if(call.status==="inProgress")this.calls.set(item.id,call);
    else{
      this.calls.delete(item.id);
      this.finished.add(item.id);
      if(this.finished.size>MAX_HISTORY)this.finished.delete(this.finished.values().next().value);
    }
    const failed=["failed","declined","interrupted"].includes(call.status);
    const pulses=[];
    if(tool==="worker_start"){
      if(call.status==="inProgress"){
        // The worker has no ID until the call returns, so the pulse goes to a new seat.
        if(!call.sent&&!call.worker){
          call.sent=true;
          pulses.push({from:"lead",to:"new",kind:"start",call:item.id});
        }
        if(call.sent)this.starting.set(item.id,{id:item.id,title:line(call.text,120)});
        return pulses;
      }
      this.starting.delete(item.id);
      if(call.status==="completed"&&/^w\d{1,9}$/.test(call.worker)){
        const w=this.worker(call.worker);
        if(!w.title&&call.text)w.title=line(call.text,200);
        if(typeof item.model==="string"&&!w.model)w.model=line(item.model,64);
        w.state??="working";
        this.remember(w,{seq:null,at:now,dir:"out",kind:"start",text:call.text});
        pulses.push({from:"lead",to:w.id,kind:"start",call:item.id,arrive:!call.sent});
      }
      return pulses;
    }
    // Only the daemon knows who received a broadcast. Wait for its recorded list.
    if(call.worker==="*")return [];
    const w=this.workers.get(call.worker);
    const kind=call.re!=null?"answer":"note";
    if(!call.sent&&call.worker&&!failed){
      call.sent=true;
      if(w)this.remember(w,{seq:null,at:now,dir:"out",kind,text:call.text,re:call.re});
      pulses.push({from:"lead",to:call.worker,kind});
    }
    if(w&&before!==call.status&&call.sent){
      if(call.status==="completed"&&call.re!=null)this.answered(w,call.re,now);
      const sent=w.history.findLast(row=>row.dir==="out"&&!row.peer&&same(row.text,call.text));
      if(sent&&failed)sent.failed=true;
    }
    return pulses;
  }

  finishTurn(){
    this.starting.clear();
    this.calls.clear();
    this.finished.clear();
  }

  // The reply can beat earlier broadcasts. Only the ordered stream advances sent.
  replied(id,re,text,seq,now=Date.now()){
    const w=this.workers.get(id);
    if(!w)return [];
    const echo=w.history.find(row=>row.seq===seq);
    if(echo){echo.by="you";return [];}
    this.remember(w,{seq,at:now,dir:"out",kind:"answer",text:clean(text),re,by:"you"});
    this.answered(w,re,now);
    return [{from:"lead",to:id,kind:"answer"}];
  }

  // The name a person reads for an agent. Lookups and routes keep the real id.
  // Read only: an agent not yet seen in the roster keeps its id until it joins.
  alias(id){
    return this.workers.get(id)?.alias??id;
  }

  describe(id){
    const w=this.workers.get(id);
    return [w?.alias??id,w?.name!=="Worker"&&w?.name,modelName(w?.model)].filter(Boolean).join(" · ");
  }

  view(connection="live",liveThrough=this.received){
    const workers=[...this.workers.values()].filter(w=>w.state).sort((a,b)=>a.order-b.order)
      .map(w=>{
        if(connection==="live")return w;
        // Later replay rows can close these questions. Keep earlier drafts available.
        if(w.question&&w.seq>liveThrough){
          const questions=new Map([...w.questions].filter(([seq])=>seq<=liveThrough));
          const state=!questions.size&&w.state==="waiting"?"offline":w.state
          return {...w,state,questions,question:questions.values().next().value??null}
        }
        if(w.state!=="working")return w;
        // A local worker_start can return before the roster subscription opens.
        return {...w,state:connection==="connecting"&&w.seq<0?"starting":"offline"};
      });
    const questions=workers.flatMap(({id,alias,name,model,questions})=>
      Array.from(questions.values(),question=>({id,alias,name,model,question}))).sort((a,b)=>a.question.seq-b.question.seq);
    const counts={working:0,waiting:0,done:0,failed:0,stopped:0};
    for(const w of workers)counts[w.state]=(counts[w.state]||0)+1;
    return {run:this.run,connection,workers,starting:[...this.starting.values()],questions,counts};
  }
}
