// Messages from workers to a lead that Fern Desktop hosts. A question or a done wakes the
// lead at once. Notes wait for the next wake, and on their own go at most once per 30 s.
export const HOLD_MS=30000;
const MAX_BYTES=96*1024, MAX_TEXT=6000;
const bytes=text=>new TextEncoder().encode(text).length;
const urgent=m=>m.kind==="question"||m.kind==="done";

function clip(text){
  const value=String(text??"").trim();
  if(value.length<=MAX_TEXT)return value;
  return value.slice(0,MAX_TEXT).replace(/[\ud800-\udbff]$/,"")+"\n[Shortened by Fern. Call worker_status for the rest.]";
}

// What the lead reads. It names each sender and says how to answer a question.
export function format(batch,describe=id=>id){
  const real=batch.filter(m=>!m.local).length;
  const intro=!real?"A note from Fern about this run.":real===1?"Fern relayed a message from a worker in this run.":
    "Fern relayed "+real+" messages from workers in this run.";
  const parts=[intro];
  for(const m of batch){
    if(m.local){parts.push("",m.text);continue;}
    const kind=m.kind==="done"?"done ("+(m.status||"idle")+")":m.kind;
    parts.push("",describe(m.from)+" · "+kind+" · #"+m.seq,clip(m.text)||"(no text)");
    if(m.kind==="question")parts.push("Answer with worker_send {\"worker\":\""+m.from+"\",\"re\":"+m.seq+",\"message\":\"…\"}.");
  }
  return parts.join("\n");
}

// `deliver(text, batch)` answers true once the chat has taken the text.
// `store(run, seq)` keeps the last delivered sequence number across restarts.
export function createInbox({deliver,describe=id=>id,store=()=>{},now=()=>Date.now(),
  setTimer=(f,ms)=>setTimeout(f,ms),clearTimer=id=>clearTimeout(id)}){
  let run=null, mark=null, seen=-1, held=[], wake=false, since=0, timer=null;

  // Only notes that are not due yet need a timer. Anything due waits for the chat to ask.
  function schedule(){
    clearTimer(timer);timer=null;
    const wait=since+HOLD_MS-now();
    if(held.length&&!wake&&wait>0)timer=setTimer(()=>{timer=null;poke();},wait);
  }
  function take(){
    const batch=[];
    let size=0;
    for(const m of held){
      const next=bytes(format([m],describe));
      if(batch.length&&size+next>MAX_BYTES)break;
      batch.push(m);size+=next;
    }
    return batch;
  }
  function poke(){
    if(!run||!held.length)return false;
    if(!wake&&now()<since+HOLD_MS){schedule();return false;}
    const batch=take();
    if(!deliver(format(batch,describe),batch))return false;
    held=held.slice(batch.length);
    const top=Math.max(-1,...batch.filter(m=>!m.local).map(m=>m.seq));
    if(top>=0){mark=Math.max(mark??-1,top);store(run,mark);}
    wake=held.some(urgent);
    since=now();
    schedule();
    return true;
  }

  return {
    // `saved` is the last delivered sequence number, or null for a run never delivered here.
    reset(next,saved=null){
      clearTimer(timer);timer=null;
      run=next||null;mark=Number.isSafeInteger(saved)?saved:null;seen=-1;held=[];wake=false;since=0;
    },
    add(m,{replay=false}={}){
      if(!run||m?.to!=="lead"||!Number.isSafeInteger(m.seq))return false;
      seen=Math.max(seen,m.seq);
      // Without a known place, replayed history is shown in the layer but never resent.
      if(mark===null&&replay)return false;
      if(mark!==null&&m.seq<=mark||held.some(h=>h.seq===m.seq))return false;
      if(!held.length)since=now();
      held.push(m);held.sort((a,b)=>(a.local?1:0)-(b.local?1:0)||a.seq-b.seq);
      if(urgent(m))wake=true;
      schedule();
      return true;
    },
    // A line from Fern itself, delivered with the next wake.
    note(text){
      if(!run)return;
      if(!held.length)since=now();
      held.push({local:true,text,seq:-1,kind:"note",to:"lead"});
      schedule();
    },
    // The mailbox finished its replay. A run seen for the first time starts after it.
    settle(){
      if(run&&mark===null){mark=seen;store(run,mark);}
    },
    // The chat may be able to take a message now.
    poke,
    // The person asked to send what is held without waiting.
    flush(){wake=held.length>0;return poke();},
    held:()=>held.filter(m=>!m.local),
    get run(){return run;},
    get mark(){return mark;}
  };
}
