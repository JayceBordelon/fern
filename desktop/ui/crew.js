// One run of the ordered roster. Only confirmed messages enter the tree.
const MAX_TEXT=8000, MAX_HISTORY=60;
const finals=new Set(["done","failed","stopped"]);
const kinds=new Set(["note","question","answer","done"]);
const ended={idle:"done",failed:"failed",stopped:"stopped"};
const roles={implement:"Coder",implement_hard:"Coder",quick:"Librarian",long_horizon:"Planner",implementer:"Coder","implementer-hard":"Coder",explore:"Explorer",
  "quick-lookup":"Librarian","long-horizon":"Planner"};

const unsafe=/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;
const cut=(text,max)=>text.length<=max?text:text.slice(0,max).replace(/[\ud800-\udbff]$/,"");
const safeText=value=>typeof value==="string"?value.replace(unsafe," "):"";
export const clean=(value,max=MAX_TEXT)=>cut(safeText(value).trim(),max);
export const line=(value,max=160)=>cut(clean(value,max*4).replace(/\s+/g," "),max);
export function modelName(model){
  const id=line(model,64);
  if(!id)return "";
  return id.replace(/^(?:agy:)?claude-(\w+)-(\d+)(?:-(\d+))?$/,(_,name,major,minor)=>name+" "+major+(minor?"."+minor:""))
    .replace(/^gpt-([\d.]+)-(\w+)$/,"$2 $1")
    .replace(/^gemini-(?:\d+-)?/,"")
    .replace(/^./,c=>c.toUpperCase());
}

// Workers share a color when their models share a family.
export function family(model){
  const id=line(model,64).toLowerCase().replace(/^agy:/,"");
  const claude=/^(?:claude-)?(opus|sonnet|haiku|fable)\b/.exec(id);
  if(claude)return claude[1];
  if(/^(?:gpt|codex|astra|sol|luna)\b|^o\d/.test(id))return "gpt"
  if(/^(gemini|neon|carbon|helium|hydrogen|argon)\b/.test(id))return "gemini"
  return "other";
}

export function roleName(item,previous){
  const key=line(item.specialist||item.role,48).toLowerCase();
  if(!key)return previous;
  return Object.hasOwn(roles,key)?roles[key]:key[0].toUpperCase()+key.slice(1);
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
    this.tasks=new Map()
    this.queue=null
    this.traffic=[]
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
    if(kind==="queue"){
      this.queue=item
      return {queue:true}
    }
    if(kind==="task"){
      const id=line(item.task_id,64)
      if(!id)return null
      const old=this.tasks.get(id)
      this.tasks.set(id,item)
      const agent=item.claimed_by, creator=item.created_by || "lead"
      if(agent && agent!==creator && old?.state!==item.state){
        if(item.state==="in_progress" && !replay){
          this.record({from:creator,to:agent,kind:"brief",text:clean(item.brief,16384)||line(item.title)})
        }
        if(item.state==="done" && !replay && !this.worker(agent).reply){
          this.record({from:agent,to:creator,kind:"done",text:clean(item.result,16384)||line(item.title),task:id})
        }
      }
      // A new attempt can reuse an existing agent, even after a finished result.
      if(old && old.state!=="in_progress" && item.state==="in_progress"){
        const worker=this.workers.get(item.claimed_by)
        if(worker?.end)beginAttempt(worker)
      }
      return {task:id}
    }
    const id=line(item.agent_id,64)
    if(!id||id==="main"||id==="lead")return null
    if(kind==="event"&&Number.isSafeInteger(item.seq)){
      if(item.seq<=this.after)return null;
      this.after=item.seq;
    }
    const time=Number.isFinite(item.ts_ms)?item.ts_ms:now;
    if(kind==="agent"){
      const w=this.worker(id);
      w.name=roleName(item,w.name)
      w.parent=item.parent_id||"lead"
      w.task=item.task_id
      w.access=item.access
      w.harness=item.harness
      w.workspace=item.workspace
      for(const field of ["model","effort","title"])if(item[field]!=null)w[field]=line(item[field],field==="title"?MAX_TEXT:64)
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

  record(exchange){
    this.traffic.push(exchange)
    if(this.traffic.length>MAX_HISTORY)this.traffic.shift()
  }

  // One protocol v1 message. Replayed history changes state but never travels.
  message(msg,{replay=false,initialRoster=true,now=Date.now()}={}){
    if(!msg||!Number.isSafeInteger(msg.seq)||!kinds.has(msg.kind))return [];
    if(msg.from!=="lead"&&!/^w\d{1,9}$/.test(msg.from)||msg.kind==="done"&&!Object.hasOwn(ended,msg.status))return [];
    // The inbox still delivers peer copies to the Orchestrator. Only the original travels.
    if(msg.copy_of!=null || msg.run && msg.run!==this.run)return []
    if(msg.to==="*" && !Array.isArray(msg.recipients))return []
    const peer=msg.from!=="lead"&&msg.to!=="lead";
    if(peer&&(!/^w\d{1,9}$/.test(msg.to)||msg.from===msg.to))return []
    const cursor=msg.to==="lead"?"received":"sent";
    if(msg.seq<=this[cursor]){
      // refer_to_user updates an existing question with the same sequence.
      // A late referral must never reopen an answered question or replay it.
      if(msg.kind==="question"){
        const w=this.workers.get(msg.from)
        const open=w?.questions.get(msg.seq) || (w?.peerQuestion===msg.seq && w.history.find(m=>m.seq===msg.seq))
        if(open)open.referred=msg.referred===true
      }
      return []
    }
    this[cursor]=msg.seq;
    const at=Number.isFinite(msg.ts_ms)?msg.ts_ms:now;
    const text=msg.kind==="question"?safeText(msg.text):clean(msg.text);
    const entry={seq:msg.seq,at,kind:msg.kind,text,re:msg.re??null,status:msg.status??null};
    const targets=msg.to==="*"?[...new Set(msg.recipients)].filter(id=>/^w\d{1,9}$/.test(id)):[msg.to]
    if(!targets.length)return []
    const exchange={...entry,from:msg.from,to:msg.to==="*"?targets:msg.to,replay}
    const result=msg.kind==="done" && this.traffic.findLast(m=>m.task && m.from===msg.from)
    if(result)Object.assign(result,exchange,{task:null})
    else this.record(exchange)
    if(peer){
      const from=this.worker(msg.from), to=this.worker(msg.to);
      if(msg.kind==="question"){
        from.peerQuestion=msg.seq
        if(msg.referred===true)entry.referred=true
      }
      this.remember(from,{...entry,dir:"in",peer:to.id})
      this.remember(to,{...entry,dir:"out",peer:from.id})
      if(msg.kind==="answer"&&msg.re!=null){
        this.answered(to,msg.re,at);
        this.answered(from,msg.re,at);
      }
      if(msg.kind==="done"&&msg.seq>=from.seq){
        from.seq=msg.seq
        finishAttempt(from,ended[msg.status],msg.seq,replay,initialRoster)
        from.reply=entry
      }
      return replay?[]:[exchange]
    }
    if(msg.from==="lead"){
      if(msg.kind==="answer"&&msg.by==="user")entry.by="you";
      for(const id of targets){
        const w=this.worker(id)
        this.remember(w,{...entry,dir:"out",to:msg.to})
        if(msg.re!=null)this.answered(w,msg.re,at)
      }
      return replay?[]:[exchange]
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
        const question={seq:msg.seq,text,at}
        if(msg.referred===true)question.referred=true
        w.questions.set(msg.seq,question)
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
    return replay?[]:[exchange]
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
    // Claude reports usage for its web-fetch helper but never a start or an end.
    const workers=[...this.workers.values()].filter(w=>w.state||w.task).sort((a,b)=>a.order-b.order)
      .map(w=>{
        if(connection==="live")return w;
        // Later replay rows can close these questions. Keep earlier drafts available.
        if(w.question&&w.seq>liveThrough){
          const questions=new Map([...w.questions].filter(([seq])=>seq<=liveThrough));
          const state=!questions.size&&w.state==="waiting"?"offline":w.state
          return {...w,state,questions,question:questions.values().next().value??null}
        }
        if(w.state!=="working")return w;
        return {...w,state:connection==="connecting"&&w.seq<0?"starting":"offline"};
      });
    const questions=workers.flatMap(({id,alias,name,model,questions,peerQuestion,history})=>{
      const open=[...questions.values()]
      const peer=peerQuestion && history.find(m=>m.seq===peerQuestion)
      if(peer?.referred)open.push(peer)
      return open.map(question=>({id,alias,name,model,question}))
    }).sort((a,b)=>a.question.seq-b.question.seq)
    const counts={working:0,waiting:0,done:0,failed:0,stopped:0};
    for(const w of workers)counts[w.state]=(counts[w.state]||0)+1;
    return {run:this.run,connection,workers,questions,counts,tasks:this.tasks,queue:this.queue,traffic:this.traffic}
  }
}
