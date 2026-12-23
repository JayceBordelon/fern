import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {test} from "node:test";
import {Crew,family,modelName} from "../ui/crew.js"
import {createInbox,format,HOLD_MS} from "../ui/inbox.js";

const fixture=JSON.parse(readFileSync(new URL("./live-fixture.json",import.meta.url)));
const run=fixture.run;

// The webview receives what live.rs forwards: one row or one v1 message of this run per line.
function feed(crew,lines=fixture.stream){
  const pulses=[];
  let live=false;
  for(const raw of lines){
    let row;
    try{row=JSON.parse(raw);}catch{continue;}
    if(row.snapshot==="end"){live=true;continue;}
    if(Object.keys(row).length!==1||row.snapshot)continue;
    if(!row.msg){crew.row(row,{replay:!live});continue;}
    if(row.msg.v===1&&row.msg.run===run)pulses.push(...crew.message(row.msg,{replay:!live}));
  }
  return pulses;
}
const ids=list=>list.map(w=>w.id);
const msg=(seq,from,to,kind,text,extra={})=>({v:1,seq,run,from,to,kind,text,re:null,ts_ms:1797886900000+seq,...extra});

test("Peer traffic travels once, in order, without making the person answer",()=>{
  const crew=new Crew(run);
  for(const id of ["w1","w2"])crew.row({event:{run_id:run,agent_id:id,kind:"agent_start"}});
  const messages=[
    msg(1,"w2","w1","question","Ready?"),
    msg(3,"w1","w2","answer","Yes",{re:1}),
    msg(5,"w2","w1","note","Thanks")
  ];
  for(const m of messages){
    const {from,to,kind,seq}=m;
    assert.deepEqual(crew.message(m).map(({from,to,kind})=>({from,to,kind})),[{from,to,kind}])
    assert.deepEqual(crew.message(msg(seq+1,from,"lead","note",m.text,{copy_of:seq,recipient:to})),[]);
    assert.deepEqual(crew.view().questions,[]);
  }
  for(const w of crew.view().workers){
    assert.deepEqual(w.history.map(m=>m.seq),[1,3,5]);
    assert.ok(w.history[0].answered);
    assert.equal(w.note,null);
  }
  const replay=new Crew(run);
  for(const m of messages)assert.deepEqual(replay.message(m,{replay:true}),[]);
  assert.deepEqual(replay.message(messages[2]),[]);
  assert.equal(replay.worker("w1").history.length,3);
});

test("Only the escalation asks the Orchestrator, even if the copy arrives alone",()=>{
  const crew=new Crew(run);
  const copy=msg(8,"w1","lead","note","[question to w2, #7] Ready?",{copy_of:7,recipient:"w2"});
  assert.deepEqual(crew.message(copy),[]);
  assert.deepEqual(crew.view().workers,[]);
  const question=msg(9,"w1","lead","question","No answer from w2",{escalated_from:7,ts_ms:copy.ts_ms+120000});
  assert.equal(crew.message(question)[0].seq,9)
  assert.equal(crew.view().questions[0].question.seq,9);
  assert.equal(crew.message(msg(10,"w1","lead","note",copy.text)).length,1);
});

test("The fixture builds ten workers in launch order with their states, questions and results",()=>{
  const crew=new Crew(run);
  const pulses=feed(crew);
  const {workers,questions,counts}=crew.view();
  assert.deepEqual(ids(workers),["w1","w2","w3","w4","w5","w6","w7","w8","w9","w10"]);
  assert.deepEqual(counts,{working:7,waiting:1,done:1,failed:1,stopped:0});
  const [w1,w2,w3]=workers;
  assert.equal(w1.name,"Researcher");assert.equal(modelName(w1.model),"Haiku 5.5");assert.equal(family(w1.model),"haiku");
  assert.equal(w1.state,"done");
  assert.equal(w1.reply.text,"Two helpers are unused: slug_old and to_slug.\nBoth are safe to delete.");
  assert.equal(w1.note.text,"Found three helpers. Two look unused.");
  assert.deepEqual(w1.progress,[1,3]);
  // The lead answered w2's question, so it works again. Its full access stays visible.
  assert.equal(w2.state,"working");assert.equal(w2.question,null);assert.equal(w2.full,true);
  assert.ok(w2.history.find(row=>row.seq===9).answered);
  assert.equal(w3.state,"failed");
  assert.equal(w3.reply.text,"Tests could not start: the fixture folder is missing.");
  assert.deepEqual(ids(questions),["w5"]);
  assert.equal(questions[0].question.text,"Which palette should the chart use?");
  assert.equal(workers[3].note.text,"Empty state drafted   in two sizes.");
  // The broadcast reached everyone who was still working when it was sent.
  for(const w of [w1,w2,w3])assert.ok(w.history.some(row=>row.seq===11&&row.dir==="out"),w.id);
  assert.ok(!workers[4].history.some(row=>row.seq===11));
  // Unknown kinds, senders and statuses, and other runs, never change anything.
  assert.ok(!crew.workers.has("../w1"));
  assert.equal(crew.workers.get("w2").history.filter(row=>row.dir==="in").length,1);
  assert.deepEqual(pulses.map(p=>`${p.from}>${p.to} ${p.kind}`),[
    "w1>lead note","w2>lead question","lead>w2 answer","lead>w1,w2,w3 note",
    "w3>lead done","w1>lead done","w5>lead question","w4>lead note"]);
  assert.equal(pulses[4].status,"failed")
  assert.equal(crew.describe("w2"),"w2 · Coder · Astra 6.3");
});

test("Replayed history changes state but never travels, and a final state holds",()=>{
  const crew=new Crew(run);
  const lines=fixture.stream.filter(line=>!line.includes("snapshot"));
  // Without the end of the snapshot, everything is replay.
  assert.deepEqual(feed(crew,["{\"snapshot\":\"begin\"}",...lines]),[]);
  assert.equal(crew.workers.get("w1").state,"done");
  // A late, older question cannot reopen a finished worker.
  assert.deepEqual(crew.message(msg(7,"w1","lead","question","Still there?")),[]);
  assert.equal(crew.workers.get("w1").state,"done");
  assert.equal(crew.view().questions.length,1);
  // The same sequence number never counts twice.
  assert.deepEqual(crew.message(msg(23,"w5","lead","question","Which palette should the chart use?")),[]);
  const stopped=new Crew(run);
  stopped.row({event:{run_id:run,agent_id:"w4",kind:"agent_start",seq:1}});
  stopped.message(msg(5,"w4","lead","done","Stopped by the lead.",{status:"stopped"}));
  stopped.row({event:{run_id:run,agent_id:"w4",kind:"agent_end",ok:true,seq:6}});
  assert.equal(stopped.workers.get("w4").state,"stopped");
  assert.equal(stopped.row({event:{run_id:"other",agent_id:"w4",kind:"agent_start",seq:9}}),null);
});

test("Roster and mailbox replay agree when a worker resumes and asks again",()=>{
  const start=seq=>({event:{run_id:run,agent_id:"w1",kind:"agent_start",seq}});
  const mail=[
    msg(2,"w1","lead","done","First result",{status:"idle"}),
    msg(5,"w1","lead","question","Second task?"),
    msg(6,"w1","lead","note","Waiting for input")
  ];
  const roster=[start(1),mail[0],{event:{...start(3).event,kind:"agent_end"}},start(4),...mail.slice(1)];
  for(let split=0;split<=roster.length;split++){
    const crew=new Crew(run);
    for(const entry of [...roster.slice(0,split),...mail,...roster.slice(split)]){
      if(entry.event)crew.row(entry);
      else assert.deepEqual(crew.message(entry,{replay:true}),[]);
    }
    const {workers:[w],questions}=crew.view();
    assert.equal(w.state,"waiting","mail after roster row "+split);
    assert.equal(questions[0].question.seq,5);
    assert.equal(w.note.seq,6);
    assert.deepEqual(w.history.map(entry=>entry.seq),[2,5,6]);
  }
});

test("A delayed waiting signal cannot replace a resumed worker's mailbox state",()=>{
  const agent={run_id:run,agent_id:"w1"};
  const start={event:{...agent,kind:"agent_start",seq:1,ts_ms:1001}};
  const waiting={worker_state:{...agent,state:"waiting",reason:"First build",ts_ms:1002}};
  const end={event:{...agent,kind:"agent_end",seq:2,ts_ms:1003}};
  const resume={event:{...start.event,seq:4,ts_ms:1005}};
  const mail=[msg(3,"w1","lead","done","Finished",{status:"idle",ts_ms:1004}),
    msg(5,"w1","lead","note","Resumed",{ts_ms:1006})];
  for(const order of [[start,waiting,end,mail[0],resume,mail[1]],[start,...mail,waiting,end,resume]]){
    const crew=new Crew(run);
    for(const row of order)if(row.kind)crew.message(row,{replay:true});else crew.row(row);
    const w=crew.workers.get("w1");
    assert.equal(w.state,"working");
    assert.equal(w.reason,"");
    crew.row({speech:{...agent,text:"Old attempt",ts_ms:1002}});
    assert.equal(w.say,"");
    crew.row({worker_state:{...waiting.worker_state,ts_ms:1007,reason:"Next build"}});
    assert.equal(w.reason,"Next build");
  }
});

test("Notes preserve waiting within an attempt and a queued restart clears it",()=>{
  const agent={run_id:run,agent_id:"w1"};
  const event=(seq,kind)=>({event:{...agent,kind,seq,ts_ms:1000+seq}});
  const waiting={worker_state:{...agent,state:"waiting",reason:"Build",ts_ms:1002}};
  const note=msg(5,"w1","lead","note","Checking",{ts_ms:1005});
  for(const restart of [false,true]){
    const roster=[event(1,"agent_start"),waiting];
    if(restart)roster.push(event(3,"agent_end"),event(4,"agent_start"));
    for(let split=0;split<=roster.length;split++){
      const crew=new Crew(run);
      for(const row of roster.slice(0,split))crew.row(row);
      crew.message(note,{replay:true});
      for(const row of roster.slice(split))crew.row(row);
      const w=crew.workers.get("w1");
      assert.equal(w.state,restart?"working":"waiting","Mailbox after row "+split);
      assert.equal(w.reason,restart?"":"Build");
    }
  }
});

test("A delayed answer marks history even when the mailbox already closed the question",()=>{
  const crew=new Crew(run);
  crew.message(msg(1,"w1","lead","question","Ship?"));
  crew.message(msg(3,"w1","lead","done","Finished",{status:"idle"}));
  crew.message(msg(2,"lead","w1","answer","Yes",{re:1}));
  const w=crew.workers.get("w1");
  assert.equal(w.history[0].answered,true);
  assert.equal(w.state,"done");
});

test("A queued resume keeps questions until a result closes them, even when mail ran ahead",()=>{
  for(const done of [true,false]){
    const crew=new Crew(run)
    crew.message(msg(2,"w1","lead","question","Choice?"),{replay:true})
    if(done)crew.message(msg(4,"w1","lead","done","Finished",{status:"idle"}),{replay:true})
    crew.message(msg(6,"w1","lead","question","Next?"),{replay:true})
    for(const [seq,kind] of [[1,"agent_start"],[3,"agent_end"],[5,"agent_start"]]){
      crew.row({event:{run_id:run,agent_id:"w1",kind,seq}})
    }
    assert.deepEqual(crew.view().questions.map(w=>w.question.seq),done?[6]:[2,6])
    assert.equal(crew.worker("w1").state,"waiting")
  }
})

test("Broadcast history and traffic follow the recipients recorded at send time",()=>{
  const broadcast=msg(5,"lead","*","note","Update",{recipients:["w1","w3"]});
  for(const replay of [true,false]){
    const crew=new Crew(run);
    // The roster snapshot includes even the agents created after this broadcast.
    for(const id of ["w1","w2","w3","w4"])crew.row({agent:{agent_id:id,run_id:run}});
    for(const [index,id] of ["w1","w2","w3"].entries()){
      crew.row({event:{agent_id:id,run_id:run,kind:"agent_start",seq:index+1}});
    }
    crew.row({event:{agent_id:"w3",run_id:run,kind:"agent_end",seq:4}});
    const pulses=crew.message(broadcast,{replay});
    crew.row({event:{agent_id:"w4",run_id:run,kind:"agent_start",seq:6}});
    assert.deepEqual(ids(crew.view().workers.filter(w=>w.history.length)),["w1","w3"]);
    assert.deepEqual(pulses.map(p=>p.to),replay?[]:[["w1","w3"]])
    assert.deepEqual(crew.message(broadcast),[]);
  }
});

test("Long runs bound message history and keep replay idempotent across both directions",()=>{
  const crew=new Crew(run);
  const first=msg(1,"w1","lead","note","first");
  crew.message(first);
  for(let seq=2;seq<=1000;seq++){
    crew.message(msg(seq*2,"w1","lead","note","Progress "+seq));

  }
  assert.equal(crew.workers.get("w1").history.length,60);
  for(const collection of Object.values(crew)){
    if(collection instanceof Map||collection instanceof Set)assert.ok(collection.size<=60);
  }
  assert.deepEqual(crew.message(first),[]);
  // The mailbox can pass a lead send that only the roster stream sees.
  assert.equal(crew.message(msg(801,"lead","w1","note","From lead")).length,1);
  assert.deepEqual(crew.message(msg(801,"lead","w1","note","From lead")),[]);
});

function clock(){
  const timers=new Map();
  let now=0,id=0;
  return {
    now:()=>now,
    setTimer:(f,ms)=>{timers.set(++id,{f,at:now+ms});return id;},
    clearTimer:key=>timers.delete(key),
    advance(ms){
      now+=ms;
      for(const [key,timer] of [...timers])if(timer.at<=now){timers.delete(key);timer.f();}
    },
    get pending(){return timers.size;}
  };
}

test("Questions and results wake the lead at once, and notes wait for a wake or 30 seconds",()=>{
  const time=clock(), sent=[], marks=[];
  let busy=false;
  const inbox=createInbox({...time,describe:id=>id+" · Coder",store:(r,seq)=>marks.push([r,seq]),
    deliver:(text,batch)=>{if(busy)return false;return sent.push([text,batch.map(m=>m.seq)]);}});
  inbox.reset(run);
  assert.deepEqual(marks,[]);
  inbox.add(msg(8,"w1","lead","note","Found three helpers."));
  assert.equal(inbox.poke(),false);
  assert.equal(time.pending,1);
  time.advance(10000);
  inbox.add(msg(9,"w2","lead","question","Keep the signature?"));
  assert.equal(inbox.poke(),true);
  assert.deepEqual(sent[0][1],[8,9]);
  assert.match(sent[0][0],/^Fern relayed 2 messages from workers in this run\./);
  assert.match(sent[0][0],/w2 · Coder · question · #9\nKeep the signature\?\nAnswer with worker_send \{"worker":"w2","re":9,"message":"…"\}\./);
  assert.equal(inbox.mark,null);
  inbox.finish(1,"steered");
  assert.equal(inbox.mark,9);
  // The next bundle waits until 30 seconds after the first receipt.
  time.advance(2000);
  inbox.add(msg(10,"w1","lead","note","Two are unused."));
  assert.equal(inbox.poke(),false);
  time.advance(HOLD_MS-2001);
  assert.equal(sent.length,1);
  time.advance(1);
  assert.deepEqual(sent.map(([,seqs])=>seqs),[[8,9],[10]]);
  inbox.finish(2,"sent");
  // A blocked wake retries even without a chat event.
  busy=true;
  inbox.add(msg(14,"w1","lead","done","All clear.",{status:"idle"}));
  assert.equal(inbox.poke(),false);
  assert.equal(time.pending,1);
  assert.deepEqual(inbox.held().map(m=>m.seq),[14]);
  busy=false;time.advance(1000);
  inbox.finish(3,"sent");
  assert.match(sent[2][0],/w1 · Coder · done \(idle\) · #14\nAll clear\./);
  assert.deepEqual(marks.at(-1),[run,14]);
  // The person's direct answer rides with the next wake.
  inbox.note("The user answered question #9 directly.",15)
  inbox.add(msg(16,"w2","lead","done","Kept it.",{status:"idle"}));
  inbox.poke();
  assert.match(sent[3][0],/The user answered question #9 directly\.\n\nw2 · Coder · done \(idle\) · #16\nKept it\.$/);
});

test("A relayed result names its task and the messages it replies to",()=>{
  const heading=fields=>format([msg(16,"w2","lead","done","Kept it.",{status:"idle",...fields})]).split("\n")[2];
  assert.equal(heading({replies_to:[9,11]}),"w2 · done (idle) · #16 · replies to #9, #11");
  assert.equal(heading({replies_to:[],task:"t3"}),"w2 · done (idle) · #16 · replies to t3");
  assert.equal(heading({replies_to:[9],task:"t3"}),"w2 · done (idle) · #16 · replies to t3, #9");
  assert.equal(heading({replies_to:[]}),"w2 · done (idle) · #16");
});

test("Restart replays unconfirmed messages, once per run and sequence",()=>{
  const sent=[], saved=new Map();
  const inbox=createInbox({...clock(),deliver:(text,batch)=>sent.push(batch.map(m=>m.seq)),
    store:(run,seq,state)=>saved.set(run,{seq,...state})});
  const question=msg(9,"w2","lead","question","Which branch?");
  inbox.reset(run);
  assert.ok(inbox.add(question));
  inbox.poke();
  assert.equal(inbox.add(question),false);
  assert.equal(saved.size,0);
  inbox.reset(run,saved.get(run));
  inbox.add(question);inbox.poke();
  inbox.finish(1,"sent");
  assert.equal(saved.size,0);
  inbox.finish(2,"sent");
  inbox.reset(run,saved.get(run));
  assert.equal(inbox.add(question),false);
  assert.equal(inbox.add(msg(10,"lead","w1","answer","Out")),false);
  inbox.reset("other");
  assert.ok(inbox.add({...question,run:"other"}));inbox.poke();
  assert.deepEqual(sent,[[9],[9],[9]]);
  inbox.reset(null);
  assert.equal(inbox.add(question),false);
});

test("An answer closes a saved gap, survives a retry and belongs to only its own chat",()=>{
  const sent=[]
  let saved
  const inbox=createInbox({...clock(),deliver:(text,batch)=>sent.push(batch.map(m=>m.seq)),
    store:(run,seq,state)=>saved={seq,...state}})
  const ask=msg(3,"w1","lead","question","Ready?")
  inbox.reset(run,{seq:4,gaps:[3]})
  assert.ok(inbox.add(ask))
  inbox.poke()
  inbox.answered(3)
  inbox.finish(1,"retry")
  assert.deepEqual(inbox.held(),[])
  assert.deepEqual(saved.gaps,[])
  assert.deepEqual(saved.answered,[3])
  inbox.answered(7)
  inbox.reset(run,saved)
  assert.equal(inbox.add({...ask,seq:7}),false)
  inbox.reset("another")
  assert.ok(inbox.add({...ask,seq:7,run:"another"}))
})

test("A rejected reply restores a skipped question after a mailbox reset or restart",()=>{
  const question=msg(3,"w1","lead","question","Ready?")
  for(const restart of [false,true]){
    let saved
    const create=()=>createInbox({...clock(),deliver:()=>1,store:(run,seq,state)=>saved={seq,...state}})
    let inbox=create()
    inbox.reset(run)
    inbox.add(question)
    inbox.answered(3)
    assert.deepEqual(inbox.held(),[])
    inbox.reset(null)
    if(restart)inbox=create()
    inbox.reset(run,saved)
    assert.equal(inbox.add(question,true),false)
    inbox.reopen(3,question)
    assert.deepEqual(saved.answered,[])
    assert.deepEqual(inbox.held(),[question])
    inbox.reset(run,saved)
    assert.ok(inbox.add(question))
    inbox.poke()
    inbox.finish(1,"sent")
    inbox.answered(3)
    inbox.reopen(3,question)
    assert.deepEqual(inbox.held(),[],"already delivered to the lead")
  }
})

test("A closed question never wakes the lead on replay or retry",()=>{
  const question=msg(3,"w1","lead","question","Ready?")
  const inbox=createInbox({...clock(),deliver:()=>1})
  inbox.reset(run)
  assert.equal(inbox.add({...question,closed:true},true),false)
  inbox.settle()
  assert.equal(inbox.poke(),false)
  inbox.reset(run)
  inbox.add(question)
  inbox.poke()
  inbox.add({...question,closed:true})
  inbox.finish(1,"retry")
  assert.deepEqual(inbox.held(),[])
})

test("Replayed mail waits for the snapshot even on a timer or manual flush",()=>{
  const time=clock(), sent=[]
  const inbox=createInbox({...time,deliver:text=>sent.push(text)})
  inbox.reset(run)
  inbox.add(msg(1,"w1","lead","question","Ready?"),true)
  time.advance(HOLD_MS)
  assert.equal(inbox.flush(),false)
  assert.equal(sent.length,0)
  inbox.settle()
  assert.ok(inbox.poke())
  assert.equal(sent.length,1)
})

test("A result takes earlier notes from every worker even within the note window",()=>{
  const time=clock(),sent=[];
  let saved;
  const inbox=createInbox({...time,deliver:(text,batch)=>sent.push(batch.map(m=>m.seq)),
    store:(run,seq,state)=>saved={seq,...state}});
  inbox.reset(run);
  inbox.add(msg(1,"w1","lead","note","A"));
  inbox.add(msg(2,"w1","lead","question","Q"));inbox.poke();inbox.finish(1,"sent");
  time.advance(1000);
  const earlier=[msg(3,"w1","lead","note","B"),msg(4,"w2","lead","note","C")]
  const done=msg(5,"w1","lead","done","D")
  for(const item of [...earlier,done])inbox.add(item)
  assert.ok(inbox.poke())
  inbox.finish(2,"steered")
  assert.deepEqual(sent,[[1,2],[3,4,5]])
  inbox.reset(run,saved)
  for(const item of [...earlier,done])assert.equal(inbox.add(item),false)
  assert.deepEqual(saved.gaps,[])
  assert.equal(saved.seq,5)
})

test("A late replay gap survives the next receipt without changing the note window",()=>{
  let saved
  const inbox=createInbox({...clock(),deliver:()=>1,store:(run,seq,state)=>saved={seq,...state}})
  inbox.reset(run)
  inbox.add(msg(2,"w2","lead","question","Q"))
  inbox.poke()
  const note=msg(1,"w1","lead","note","Earlier")
  inbox.add(note,true)
  inbox.finish(1,"sent")
  assert.deepEqual(saved.gaps,[1])
  assert.equal(saved.lastNote,null)
  inbox.reset(run,saved)
  assert.ok(inbox.add(note))
})

test("A question wakes the lead even behind a full batch of notes",()=>{
  const sent=[];
  const inbox=createInbox({...clock(),deliver:(text,batch)=>sent.push(batch)});
  inbox.reset(run);
  for(let i=1;i<=20;i++)inbox.add(msg(i,"w1","lead","note","x".repeat(6000)));
  inbox.add(msg(21,"w2","lead","question","Urgent"));inbox.poke();
  assert.equal(sent[0][0].seq,1)
  assert.ok(inbox.held().length)
  inbox.finish(1,"sent")
  assert.ok(inbox.poke())
  assert.deepEqual(sent.flat().map(m=>m.seq),Array.from({length:21},(_,i)=>i+1))
});

test("A long question keeps its last line and travels in a batch of its own",()=>{
  const text="🌿".repeat(50000)+"\nFinal line";
  const sent=[];
  const inbox=createInbox({...clock(),deliver:value=>sent.push(value)});
  inbox.reset(run);
  inbox.add(msg(1,"w1","lead","question",text))
  inbox.add(msg(2,"w1","lead","note","Later"))
  inbox.poke();
  assert.ok(sent[0].includes(text));
  assert.doesNotMatch(sent[0],/worker_status|Later/);
  assert.match(sent[0],/Answer with worker_send/);
});

test("A large burst goes out in bundles under the size limit",()=>{
  const sent=[];
  const inbox=createInbox({deliver:text=>sent.push(text)});
  inbox.reset(run);
  for(let n=1;n<=40;n++)inbox.add(msg(n,"w1","lead","done","x".repeat(9000),{status:"idle"}));
  while(inbox.poke())inbox.finish(sent.length,"sent");
  assert.ok(sent.length>1);
  for(const text of sent)assert.ok(new TextEncoder().encode(text).length<=96*1024);
  assert.equal(sent.join("").split("x".repeat(9000)).length-1,40);
  assert.equal(format([msg(3,"w1","lead","note","")]).split("\n").at(-1),"(no text)");
});

// --- The layer's own rendering, on a small DOM.

test("Escalating a peer question clears its peer status and preserves a completed attempt",()=>{
  const crew=new Crew(run)
  const agent={agent_id:"w1",run_id:run}
  crew.row({event:{...agent,kind:"agent_start",seq:1}})
  const ask=seq=>crew.message(msg(seq,"w1","w2","question","Ready?"))
  const escalate=seq=>crew.message(msg(seq+1,"w1","lead","question","Ready?",{escalated_from:seq}))
  ask(2)
  const worker=crew.worker("w1")
  assert.equal(worker.question.peer,"w2")
  escalate(2)
  assert.equal(worker.question.peer,undefined)
  assert.equal(worker.question.seq,3)
  ask(4)
  crew.message(msg(5,"w1","lead","done","Done",{status:"idle"}))
  const end=worker.end
  crew.message(msg(6,"w1","lead","question","Ready?",{escalated_from:4}))
  assert.equal(worker.end,end)
  assert.equal(worker.state,"done")
  assert.equal(worker.reply.text,"Done")
  assert.equal(worker.question,null)
})

test("Reading an alias never adds a worker, and s1 and s2 hold as agents join",()=>{
  const crew=new Crew(run);
  const join=(id,seq)=>{
    crew.row({agent:{agent_id:id,run_id:run,specialist:"general-purpose"}});
    crew.row({event:{agent_id:id,run_id:run,kind:"agent_start",seq}});
  };
  join("afdd8e1eb5321a4c",1);
  assert.equal(crew.alias("afdd8e1eb5321a4c"),"s1");
  const before=[...crew.workers.keys()];
  assert.equal(crew.alias("b07e2d9f4a6c81e3"),"b07e2d9f4a6c81e3");
  assert.equal(crew.alias("w9"),"w9");
  assert.deepEqual([...crew.workers.keys()],before);
  assert.equal(crew.workers.has("b07e2d9f4a6c81e3"),false);
  join("b07e2d9f4a6c81e3",2);
  assert.equal(crew.alias("b07e2d9f4a6c81e3"),"s2");
  assert.equal(crew.alias("afdd8e1eb5321a4c"),"s1");
  join("c4e91f07d2a8b56d",3);
  assert.equal(crew.alias("c4e91f07d2a8b56d"),"s3");
  assert.equal(crew.alias("b07e2d9f4a6c81e3"),"s2");
  assert.equal(crew.alias("afdd8e1eb5321a4c"),"s1");
});

test("A restart keeps all unanswered questions, including a second peer question",()=>{
  const crew=new Crew(run)
  const start=seq=>crew.row({event:{run_id:run,agent_id:"w1",kind:"agent_start",seq}})
  start(1)
  crew.message(msg(2,"w1","lead","question","Color?",{referred:true}))
  crew.message(msg(3,"w1","w2","question","Width?"))
  crew.message(msg(4,"w1","w3","question","Height?"))
  start(5)
  const w=crew.worker("w1")
  assert.equal(w.state,"waiting")
  assert.equal(w.question.referred,true)
  assert.deepEqual([...w.questions.keys()],[2,3,4])
  crew.message(msg(6,"lead","w1","answer","Green",{re:2}))
  crew.message(msg(7,"w3","w1","answer","Ten",{re:4}))
  assert.equal(w.question.peer,"w2")
  assert.equal(w.state,"waiting")
  crew.message(msg(9,"w1","lead","question","Contrast?"))
  start(8)
  assert.deepEqual([...w.questions.keys()],[3,9])
})

test("Answering either number settles the peer question and its escalation only",()=>{
  for(const [from,re] of [["w2",1],["lead",3]]){
    const closed=[]
    const crew=new Crew(run,{onClose:seq=>closed.push(seq)})
    crew.message(msg(1,"w1","w2","question","Color?"))
    crew.message(msg(2,"w1","lead","question","Width?",{referred:true}))
    const escalated=msg(3,"w1","lead","question","Color?",{escalated_from:1,referred:true})
    crew.message(escalated)
    crew.message(msg(4,from,"w1","answer","Green",{re}))
    crew.message(escalated)
    assert.deepEqual(closed,[3])
    assert.deepEqual(crew.view().questions.map(q=>q.question.seq),[2])
    assert.deepEqual(crew.worker("w1").history.filter(m=>m.answered).map(m=>m.seq),[1,3])
    assert.ok(crew.worker("w2").history[0].answered)
    assert.equal(crew.worker("w1").state,"waiting")
  }
})

test("An undelivered answer leaves the user referral and question open, including on replay",()=>{
  for(const replay of [true,false]){
    const delivered=[]
    const crew=new Crew(run,{onMessage:m=>delivered.push(m.kind)})
    crew.message(msg(1,"w1","lead","question","Color?",{referred:true}),{replay})
    const answer=msg(2,"lead","w1","answer","Green",{re:1,by:"user",rejected:["w1"]})
    assert.deepEqual(crew.message(answer,{replay}),[])
    assert.equal(crew.view().questions[0].question.referred,true)
    assert.equal(crew.worker("w1").history[0].answered,undefined)
    assert.deepEqual(delivered,replay?[]:["question"])
    assert.equal(crew.traffic.length,1)
    crew.message(msg(3,"lead","w1","answer","Blue",{re:1}))
    assert.deepEqual(crew.view().questions,[])
  }
})

test("task_done closes questions before the end of the turn without marking them answered",()=>{
  const crew=new Crew(run)
  crew.row({event:{run_id:run,agent_id:"w1",kind:"agent_start",seq:1}})
  const q=msg(2,"w1","lead","question","Go?",{referred:true})
  const peer=msg(3,"w1","w2","question","When?")
  for(const question of [q,peer])crew.message(question)
  for(const question of [q,peer])crew.message({...question,closed:true})
  const w=crew.worker("w1")
  assert.equal(w.end,null)
  assert.equal(w.state,"working")
  assert.equal(w.question,null)
  assert.equal(w.history.some(m=>m.answered),false)
  assert.deepEqual(crew.view().questions,[])
  const reopened=new Crew(run)
  reopened.message({...q,closed:true},{replay:true})
  assert.deepEqual(reopened.view().questions,[])
})

test("A first result confirms one task delivery and later replies keep their own message numbers",()=>{
  const sent=[]
  const crew=new Crew(run,{onMessage:m=>sent.push(m)})
  crew.row({task:{run_id:run,task_id:"t1",state:"done",claimed_by:"w1",created_by:"lead"}})
  crew.message(msg(2,"w1","lead","done","Done",{status:"idle",task:"t1",replies_to:[]}))
  crew.message(msg(3,"lead","w1","note","One change"))
  crew.message(msg(4,"w1","lead","done","Changed",{status:"idle",replies_to:[3]}))
  assert.deepEqual(sent.map(m=>m.seq),[2,3,4])
  assert.equal(crew.traffic[0].task,"t1")
  assert.equal(crew.traffic[2].task,undefined)
  assert.deepEqual(crew.worker("w1").reply.replies_to,[3])
})

test("A live rejection restores the question and referral after the answer cleared both copies",()=>{
  for(const [from,re] of [["w2",1],["lead",2]]){
    const inbox=createInbox({...clock(),deliver:()=>1})
    inbox.reset(run)
    const crew=new Crew(run,{onClose:seq=>inbox.answered(seq),onReopen:(seq,q)=>inbox.reopen(seq,q)})
    const original=msg(1,"w1","w2","question","Color?")
    const passed=msg(2,"w1","lead","question","Color?",{escalated_from:1})
    const answer=msg(3,from,"w1","answer","Green",{re,...(re===2?{asked:1}:{})})
    inbox.add(passed)
    for(const q of [original,passed])crew.message({...q,referred:true})
    crew.message(answer)
    for(const q of [original,passed])crew.message(q)
    assert.deepEqual(inbox.held(),[])
    assert.deepEqual(crew.view().questions,[])
    crew.message({...answer,rejected:["w1"]})
    for(const q of [original,passed])crew.message({...q,referred:true})
    assert.deepEqual(crew.view().questions.map(({question:q})=>[q.seq,q.referred]),[[2,true]])
    assert.deepEqual(inbox.held().map(q=>q.seq),[2])
    assert.deepEqual(crew.traffic.map(m=>m.seq),[1,2])
    for(const id of ["w1","w2"])assert.ok(crew.worker(id).history.every(m=>!m.answered && m.seq!==3))
    crew.message(msg(4,"w2","w1","answer","Blue",{re:1}))
    crew.message({...answer,rejected:["w1"]})
    assert.equal(crew.worker("w1").question,null)
    assert.deepEqual(inbox.held(),[])
  }
})

test("A rejected answer alone can reopen a question after history rolls over, until closure",()=>{
  const crew=new Crew(run)
  const question=msg(1,"w1","w2","question","Units?")
  const answer=msg(2,"w2","w1","answer","Meters",{re:1})
  crew.message(question)
  crew.message(answer)
  for(let seq=3;seq<70;seq++)crew.message(msg(seq,"w2","w1","note","Update"))
  crew.message({...answer,rejected:["w1"]})
  assert.equal(crew.worker("w1").question?.text,"Units?")
  assert.equal(crew.worker("w1").state,"waiting")
  crew.message({...answer,seq:70})
  crew.message({...question,closed:true})
  crew.message({...answer,seq:70,rejected:["w1"]})
  assert.equal(crew.worker("w1").question,null)
})

test("Closed questions keep their answer, and rejected questions and broadcasts lose only failed deliveries",()=>{
  const crew=new Crew(run)
  const question=msg(1,"w1","w2","question","Units?")
  crew.message(question)
  crew.message(msg(2,"w2","w1","answer","Meters",{re:1}))
  crew.message({...question,closed:true})
  assert.equal(crew.worker("w1").history[0].answered,true)
  const failed={...question,seq:3}
  crew.message(failed)
  crew.message({...failed,rejected:["w2"]})
  assert.equal(crew.worker("w1").question,null)
  const note=msg(4,"lead","*","note","Ready",{recipients:["w1","w2","w3"]})
  crew.message(note)
  for(const rejected of [["w2"],["w2","w3"]])crew.message({...note,rejected})
  assert.deepEqual(crew.traffic.map(m=>m.seq),[1,2,4])
  assert.deepEqual(crew.traffic.at(-1).to,["w1"])
  assert.deepEqual(crew.worker("w2").history.map(m=>m.seq),[1,2])
  assert.deepEqual(crew.worker("w3").history,[])
  crew.message({...note,rejected:note.recipients})
  assert.deepEqual(crew.traffic.map(m=>m.seq),[1,2])
})

test("A rejected answer on restart undoes the lead's saved receipt in either replay order",()=>{
  for(const mailFirst of [true,false]){
    const q=msg(3,"w1","lead","question","Ready?",{referred:true})
    const answer=msg(4,"lead","w1","answer","Yes",{re:3})
    let saved
    const start=()=>{
      const inbox=createInbox({...clock(),deliver:()=>1,store:(run,seq,state)=>saved={seq,...state}})
      inbox.reset(run,saved)
      const crew=new Crew(run,{onClose:seq=>inbox.answered(seq),onReopen:(seq,q)=>inbox.reopen(seq,q)})
      return {inbox,crew}
    }
    const first=start()
    first.crew.message(q)
    first.crew.message(answer)
    assert.deepEqual(saved.answered,[3])
    const {inbox,crew}=start()
    if(mailFirst)inbox.add(q,true)
    crew.message(q,{replay:true})
    crew.message({...answer,rejected:["w1"]},{replay:true})
    if(!mailFirst)inbox.add(q,true)
    inbox.settle()
    assert.deepEqual(saved.answered,[])
    assert.deepEqual(inbox.held().map(m=>m.seq),[3])
    assert.ok(crew.worker("w1").question.referred)
  }
})
