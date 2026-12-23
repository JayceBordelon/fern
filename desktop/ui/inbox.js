// Messages from workers to a lead that Fern Desktop hosts. A question or a done wakes the
// lead at once. Notes wait for the next wake, and on their own go at most once per 30 s.
export const HOLD_MS=30000;
// A single longer message travels on its own. The daemon already limits each record.
const MAX_BYTES=96*1024;
const bytes=text=>new TextEncoder().encode(text).length;
const urgent=m=>m.kind==="question"||m.kind==="done";

// What the lead reads. It names each sender, what a result replies to and how to answer a question.
export function format(batch,describe=id=>id){
  const real=batch.filter(m=>!m.local).length;
  const intro=!real?"A note from Fern about this run.":real===1?"Fern relayed a message from a worker in this run.":
    "Fern relayed "+real+" messages from workers in this run.";
  const parts=[intro];
  for(const m of batch){
    if(m.local){parts.push("",m.text);continue;}
    const kind=m.kind==="done"?"done ("+(m.status||"idle")+")":m.kind;
    const answers=[m.task,...(m.replies_to||[]).map(seq=>"#"+seq)].filter(Boolean).join(", ");
    parts.push("",describe(m.from)+" · "+kind+" · #"+m.seq+(answers&&" · replies to "+answers),m.text||"(no text)");
    if(m.kind==="question")parts.push("Answer with worker_send {\"worker\":\""+m.from+"\",\"re\":"+m.seq+",\"message\":\"…\"}.");
  }
  return parts.join("\n");
}

// Only the follow-up queue's receipt commits a delivery.
export function createInbox({deliver,describe=id=>id,store=()=>{},now=()=>Date.now(),
  setTimer=(f,ms)=>setTimeout(f,ms),clearTimer=id=>clearTimeout(id)}){
  let run=null, mark=null, gaps=new Set(), held=[], flight=null, timer=null;
  const answered=new Set(), reported=new Set()
  let since=0, lastNote=null, flush=false, replaying=false, paused=false;
  const due=()=>lastNote!==null&&lastNote+HOLD_MS>since?lastNote+HOLD_MS:since+HOLD_MS;
  // Direct replies replay from the roster. Keep receipts here, never reply text.
  function save(){
    store(run,mark,{gaps:[...gaps],lastNote,answered:[...answered],reported:[...reported]})
  }

  function schedule(){
    clearTimer(timer);timer=null;
    if(!held.length||flight||replaying||paused)return;
    const wait=flush||held.some(urgent)?0:due()-now();
    // Chat events normally wake us immediately. Retry a blocked wake at most once a second.
    timer=setTimer(poke,wait>0?wait:1000);
  }
  function take(){
    const batch=[];
    let size=0;
    // Merge direct reply notices from the roster with mail in ledger order.
    // A wake drains earlier notes first, even when it takes several batches.
    held.sort((a,b)=>a.seq-b.seq)
    for(const m of held){
      const next=bytes(format([m],describe));
      if(batch.length&&size+next>MAX_BYTES)break;
      batch.push(m);size+=next;
    }
    return batch;
  }
  function poke(){
    if(!run||flight||!held.length||replaying||paused)return false;
    if(!flush&&!held.some(urgent)&&now()<due()){schedule();return false;}
    const batch=take();
    const id=deliver(format(batch,describe),batch);
    if(!id){if(id===false)schedule();return false;}
    flight={id,batch};
    held.splice(0,batch.length)
    flush=false;
    schedule();
    return true;
  }
  function finish(id,result){
    if(flight?.id!==id)return;
    const {batch}=flight;flight=null;
    if(result==="retry")held.unshift(...batch.filter(m=>!answered.has(m.seq)));
    if(result==="sent"||result==="steered"){
      if(batch.some(m=>!m.local&&m.kind==="note"))lastNote=now();
      for(const m of batch){
        if(m.local){
          reported.add(m.seq)
          continue
        }
        mark=Math.max(mark??-1,m.seq);
        gaps.delete(m.seq);
      }
      for(const m of held)if(!m.local&&m.seq<=mark)gaps.add(m.seq);
      save()
    }
    schedule();
    return batch;
  }
  function hold(m){
    if(!held.length)since=now();
    held.push(m);
    schedule();
  }
  return {
    reset(next,saved=null){
      clearTimer(timer);timer=null;
      answered.clear();
      reported.clear()
      for(const seq of saved?.answered??[])answered.add(seq)
      for(const seq of saved?.reported??[])reported.add(seq)
      run=next||null;mark=saved?.seq??null;gaps=new Set(saved?.gaps);
      lastNote=saved?.lastNote??null;held=[];flight=null;flush=false;replaying=false;paused=false;
    },
    // Keep receiving mail across a disconnect, but only try delivery while connected.
    connected(value){paused=!value;schedule();},
    settle(){replaying=false;schedule();},
    add(m,replay=false){
      if(!run||m?.to!=="lead"||!Number.isSafeInteger(m.seq))return false;
      if(replay)replaying=true;
      if(m.kind==="question"&&m.closed){
        this.answered(m.seq)
        return false
      }
      if(answered.has(m.seq))return false;
      if(mark!==null&&m.seq<=mark&&!gaps.has(m.seq))return false;
      if(held.some(h=>h.seq===m.seq)||flight?.batch.some(h=>h.seq===m.seq))return false;
      hold(m);
      return true;
    },
    answered(seq){
      if(!run||!Number.isSafeInteger(seq)||answered.has(seq))return
      answered.add(seq)
      gaps.delete(seq);
      held=held.filter(m=>m.seq!==seq);
      save()
      schedule();
    },
    reopen(seq,question){
      if(!run||!answered.delete(seq))return
      save()
      // Mail can replay before the roster corrects a rejected reply.
      // Keep the lead's own delivery receipt if it already read the question.
      if(question)this.add(question)
    },
    note(text,seq){
      if(!run||reported.has(seq)||held.some(m=>m.seq===seq)||flight?.batch.some(m=>m.seq===seq))return
      hold({local:true,text,seq,kind:"note",to:"lead"})
    },
    poke,finish,
    flush(){flush=held.length>0;return poke();},
    held:()=>held.filter(m=>!m.local),
    get run(){return run;},
    get mark(){return mark;}
  };
}
