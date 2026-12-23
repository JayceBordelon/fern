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

const original=q=>q.escalated_from??q.seq
const answeredId=(w,msg)=>msg.asked??w.history.find(m=>m.seq===msg.re)?.escalated_from??msg.re

function beginAttempt(w){
  resetSignals(w);
  // An agent can restart while its other questions are still open.
  w.state=w.question?"waiting":"working"
  w.reply=null
  w.end=null
}

// The roster end and its final reply describe the same attempt, even on separate frames.
function finishAttempt(w,state,seq,replay,initialRoster){
  // New failures in a reconnect snapshot still need attention, without replaying traffic.
  if(!w.end||w.reply)w.end={seq,replay:replay&&(initialRoster||state!=="failed")}
  w.state=state;w.reason="";w.orphan=false;
}

export class Crew {
  constructor(run="",{onMessage,onClose,onReopen}={}){
    this.onMessage=onMessage
    this.onClose=onClose
    this.onReopen=onReopen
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
        step:"",progress:null,cost:null,unpriced:false,questions:new Map(),answers:new Map(),note:null,reply:null,end:null,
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
      const owner=this.workers.get(agent)
      if(owner && (!owner.task || owner.task===id) && (finals.has(item.state)||item.state==="cancelled")){
        this.closeAll(owner)
      }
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
      // When mail ran ahead, keep questions and results but drop the old turn's signals.
      if(seq<w.seq){
        if(item.kind!=="agent_start"&&item.kind!=="agent_end")return null;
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
        // An end can be followed by an immediate restart with the same
        // open questions. Only the result or an explicit closure settles them.
        if(!w.question&&(!finals.has(w.state)||w.orphan))this.finish(w,item.ok===false||item.ok===0?"failed":"done",seq,replay,initialRoster)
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

  // Both numbers refer to one question. Keep its place when it passes up
  // to the Orchestrator, whose mailbox knows only the second number.
  close(w,id){
    const question=w.questions.get(id)
    if(!question)return
    w.questions.delete(id)
    if(!question.peer)this.onClose?.(question.seq)
    if(!w.question&&w.state==="waiting")w.state="working"
    return question
  }

  closeAll(w){
    for(const id of w.questions.keys())this.close(w,id)
    w.answers.clear()
  }

  ask(w,msg,entry){
    const id=original(msg)
    if(msg.closed || w.answers.has(id) || msg.escalated_from!=null && w.reply)return
    const question={...entry}
    if(msg.to!=="lead")question.peer=msg.to
    if(msg.referred || w.questions.get(id)?.referred)question.referred=true
    w.questions.set(id,question)
    w.state="waiting"
    w.reason=""
  }

  markAnswer(w,id,answered){
    for(const row of w.history){
      if(row.kind!=="question" || original(row)!==id)continue
      row.answered=answered
      const other=this.workers.get(row.peer)?.history.find(m=>m.seq===row.seq)
      if(other)other.answered=answered
    }
  }

  answer(w,msg,at){
    const id=answeredId(w,msg)
    const question=this.close(w,id)
    if(question){
      // A rejection can arrive after the question has left the recent history.
      w.answers.set(id,{question,replies:new Set()})
      w.changed=Math.max(w.changed,at)
    }else if(msg.from==="lead"){
      // The roster can have the answer before the mailbox has the question.
      this.onClose?.(msg.re)
    }
    w.answers.get(id)?.replies.add(msg.seq)
    this.markAnswer(w,id,true)
  }

  reject(msg){
    const {from,to,seq,rejected}=msg
    const remove=id=>{
      const w=this.workers.get(id)
      if(w)w.history=w.history.filter(m=>m.seq!==seq)
    }
    for(const id of rejected)remove(id)
    if(to!=="*")remove(from)
    const index=this.traffic.findIndex(m=>m.seq===seq)
    if(index!==-1){
      const event=this.traffic[index]
      if(to==="*")event.to=event.to.filter(id=>!rejected.includes(id))
      if(to!=="*"||!event.to.length)this.traffic.splice(index,1)
    }
    if(msg.kind==="question"){
      const w=this.workers.get(from)
      if(w)this.close(w,original(msg))
    }
    if(msg.kind!=="answer")return
    const w=this.workers.get(to)
    if(!w)return
    const id=answeredId(w,msg)
    const saved=w.answers.get(id)
    if(saved){
      if(!saved.replies.delete(seq)||saved.replies.size)return
      w.answers.delete(id)
      w.questions.set(id,saved.question)
      this.markAnswer(w,id,false)
      w.state="waiting"
      w.reason=""
    }
    // On replay the answer may already be rejected in the first row we see.
    const q=w.questions.get(id)
    if(q&&!q.peer)this.onReopen?.(q.seq,{...q,from:to,to:"lead"})
  }

  // Claude sends no end for helpers cut off with their worker. Its process has
  // ended, so they have too. A late end can still correct the outcome.
  finish(w,state,seq,replay,initialRoster){
    finishAttempt(w,state,seq,replay,initialRoster)
    for(const helper of this.workers.values()){
      if(helper.parent!==w.id||helper.task||!helper.alias.startsWith("s")||!helper.state||finals.has(helper.state))continue
      this.finish(helper,"stopped",seq,replay,initialRoster)
      helper.orphan=true
    }
  }

  record(exchange){
    if(!exchange.replay)this.onMessage?.(exchange)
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
    const update=msg.seq<=this[cursor]
    this[cursor]=Math.max(this[cursor],msg.seq)
    if(msg.rejected?.includes(msg.to) || update && msg.rejected?.length){
      this.reject(msg)
      return []
    }
    if(update){
      if(msg.kind==="question"){
        const w=this.workers.get(msg.from)
        if(!w)return []
        const id=original(msg), open=w.questions.get(id)
        if(msg.closed){
          this.close(w,id)
          w.answers.delete(id)
        }else if(open)open.referred=msg.referred===true
      }
      return []
    }
    const at=Number.isFinite(msg.ts_ms)?msg.ts_ms:now;
    const text=msg.kind==="question"?safeText(msg.text):clean(msg.text);
    const entry={seq:msg.seq,at,kind:msg.kind,text,re:msg.re??null,status:msg.status??null};
    if(msg.escalated_from!=null)entry.escalated_from=msg.escalated_from
    if(msg.asked!=null)entry.asked=msg.asked
    if(msg.kind==="done" || msg.kind==="note"){
      if(msg.task)entry.task=msg.task
      if(Array.isArray(msg.replies_to))entry.replies_to=msg.replies_to
    }
    const targets=msg.to==="*"?[...new Set(msg.recipients)].filter(id=>
      /^w\d{1,9}$/.test(id)&&!msg.rejected?.includes(id)):[msg.to]
    if(!targets.length)return []
    const exchange={...entry,from:msg.from,to:msg.to==="*"?targets:msg.to,replay}
    // task_done and the first result describe one delivery, even several
    // frames apart. Later results name their own mail and travel separately.
    const result=msg.kind==="done" && this.traffic.findLast(m=>m.task && m.seq==null &&
      m.from===msg.from && (!msg.task || m.task===msg.task))
    if(result)Object.assign(result,exchange)
    else this.record(exchange)
    if(peer){
      const from=this.worker(msg.from), to=this.worker(msg.to);
      if(msg.kind==="question" && msg.seq>=from.seq)this.ask(from,msg,entry)
      this.remember(from,{...entry,dir:"in",peer:to.id})
      this.remember(to,{...entry,dir:"out",peer:from.id})
      if(msg.kind==="answer"&&msg.re!=null){
        this.answer(to,msg,at)
      }
      if(msg.kind==="done"&&msg.seq>=from.seq){
        from.seq=msg.seq
        this.closeAll(from)
        this.finish(from,ended[msg.status],msg.seq,replay,initialRoster)
        from.reply=entry
      }
      return replay?[]:[exchange]
    }
    if(msg.from==="lead"){
      if(msg.kind==="answer"&&msg.by==="user")entry.by="you";
      for(const id of targets){
        const w=this.worker(id)
        this.remember(w,{...entry,dir:"out",to:msg.to})
        if(msg.kind==="answer"&&msg.re!=null)this.answer(w,msg,at)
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
        this.ask(w,msg,entry)
      }else if(msg.kind==="done"){
        this.closeAll(w)
        this.finish(w,ended[msg.status],msg.seq,replay,initialRoster)
        w.reply=entry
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

  view(connection="live",liveThrough=Math.max(this.received,this.sent)){
    // Claude reports usage for its web-fetch helper but never a start or an end.
    const workers=[...this.workers.values()].filter(w=>w.state||w.task).sort((a,b)=>a.order-b.order)
      .map(w=>{
        if(connection==="live")return w;
        // Later replay rows can close these questions. Keep earlier drafts available.
        if(w.question){
          const questions=new Map([...w.questions].filter(([,q])=>q.seq<=liveThrough));
          const state=!questions.size&&w.state==="waiting"?"offline":w.state
          return {...w,state,questions,question:questions.values().next().value??null}
        }
        if(w.state!=="working")return w;
        return {...w,state:connection==="connecting"&&w.seq<0?"starting":"offline"};
      });
    const questions=workers.flatMap(({id,alias,name,model,questions})=>{
      const open=[...questions.values()].filter(q=>!q.peer||q.referred)
      return open.map(question=>({id,alias,name,model,question}))
    }).sort((a,b)=>a.question.seq-b.question.seq)
    const counts={working:0,waiting:0,done:0,failed:0,stopped:0};
    for(const w of workers)counts[w.state]=(counts[w.state]||0)+1;
    return {run:this.run,connection,workers,questions,counts,tasks:this.tasks,queue:this.queue,traffic:this.traffic}
  }
}
