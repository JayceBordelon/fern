import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {test} from "node:test";
import {Crew,family,fernTool,modelName} from "../ui/crew.js";
import {createInbox,format,HOLD_MS} from "../ui/inbox.js";
import {fakeDom} from "./fake-dom.mjs";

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
    assert.deepEqual(crew.message(m),[{from,to,kind}]);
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
  assert.deepEqual(crew.message(question),[{from:"w1",to:"lead",kind:"question",status:null}]);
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
    "w1>lead note","w2>lead question","lead>w2 answer","lead>w1 note","lead>w2 note","lead>w3 note",
    "w3>lead done","w1>lead done","w5>lead question","w4>lead note"]);
  assert.equal(pulses[6].status,"failed");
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

test("An early mailbox replay keeps only the questions from a queued resume",()=>{
  const crew=new Crew(run);
  for(const seq of [2,5])crew.message(msg(seq,"w1","lead","question","Choice?"),{replay:true});
  for(const [seq,kind] of [[1,"agent_start"],[3,"agent_end"],[4,"agent_start"]]){
    crew.row({event:{run_id:run,agent_id:"w1",kind,seq}});
  }
  assert.deepEqual(crew.view().questions.map(w=>w.question.seq),[5]);
  assert.equal(crew.workers.get("w1").state,"waiting");
});

test("The lead's calls travel out once, and the daemon's copy of a send does not travel again",()=>{
  const crew=new Crew(run);
  feed(crew,fixture.stream.slice(0,7));
  crew.message(msg(9,"w2","lead","question","Should I keep the legacy slugify(text, sep) signature?"));
  const out=[];
  for(const event of fixture.chat){
    out.push(crew.call(event.item));
    if(out.length===1)assert.deepEqual(crew.view().starting,[{id:"t1/tool-0",title:""}]);
    if(out.length===2)assert.deepEqual(crew.view().starting,[{id:"t1/tool-0",title:"Survey the slug helpers"}]);
  }
  assert.deepEqual(out[0],[{from:"lead",to:"new",kind:"start",call:"t1/tool-0"}]);
  assert.deepEqual(out[1],[]);
  assert.deepEqual(out[2],[{from:"lead",to:"w1",kind:"start",call:"t1/tool-0",arrive:false}]);
  assert.deepEqual(crew.view().starting,[]);
  assert.deepEqual(out[3],[]);
  assert.deepEqual(out[4],[{from:"lead",to:"w2",kind:"answer"}]);
  // The answer settles the question only once the call succeeds.
  assert.equal(crew.workers.get("w2").state,"working");
  assert.equal(crew.workers.get("w2").question,null);
  assert.deepEqual(out.slice(6),[[],[],[],[]]);
  assert.deepEqual(fernTool({text:"mcp__fern__worker_start"}),"worker_start");
  assert.equal(fernTool({text:"fern · worker_send"}),null);
  assert.equal(fernTool({kind:"mcpToolCall",text:"fern · worker_send"}),"worker_send");
  // Only the daemon's broadcast can identify the recipients.
  const recipients=["w1","w2","w3"];
  const sent=crew.message(msg(11,"lead","*","note","Use pnpm for installs, not npm.",{recipients}));
  assert.deepEqual(sent.map(p=>p.to),recipients);
  for(const id of ["w1","w2","w3"]){
    const sent=crew.workers.get(id).history.filter(row=>row.dir==="out"&&row.text.startsWith("Use pnpm"));
    assert.deepEqual(sent.map(row=>row.seq),[11],id);
  }
  const failed=new Crew(run);
  feed(failed,fixture.stream.slice(0,7));
  failed.call({id:"x",role:"activity",text:"mcp__fern__worker_send",status:"inProgress",worker:"w3",target:"Stop"});
  failed.call({id:"x",role:"activity",text:"mcp__fern__worker_send",status:"failed",worker:"w3"});
  assert.equal(failed.workers.get("w3").history.at(-1).failed,true);
});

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
    assert.deepEqual(pulses.map(p=>p.to),replay?[]:["w1","w3"]);
    assert.deepEqual(crew.message(broadcast),[]);
  }
});

test("Long runs forget finished calls and keep replay idempotent across both directions",()=>{
  const crew=new Crew(run);
  const first=msg(1,"w1","lead","note","first");
  crew.message(first);
  for(let seq=2;seq<=1000;seq++){
    crew.message(msg(seq*2,"w1","lead","note","Progress "+seq));
    crew.call({id:"send"+seq,text:"mcp__fern__worker_send",worker:"w1",status:"completed",target:"Note "+seq});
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

test("A question and the person's answer make a round trip",()=>{
  const crew=new Crew(run);
  feed(crew,fixture.stream.slice(0,7));
  crew.message(msg(9,"w2","lead","question","Keep the old signature?"));
  assert.equal(crew.workers.get("w2").state,"waiting");
  assert.deepEqual(crew.replied("w2",9,"Keep it.",10),[{from:"lead",to:"w2",kind:"answer"}]);
  assert.deepEqual(crew.message(msg(10,"lead","w2","answer","Keep it.",{re:9})),[]);
  const w2=crew.workers.get("w2");
  assert.equal(w2.state,"working");
  assert.deepEqual(w2.history.map(row=>[row.dir,row.kind,row.by??"",!!row.answered]),
    [["in","question","",true],["out","answer","you",false]]);
  assert.deepEqual(crew.replied("w9",1,"Nobody",11),[]);
  const replay=new Crew(run);
  replay.message(msg(10,"lead","w2","answer","Keep it.",{re:9,by:"user"}),{replay:true});
  assert.equal(replay.workers.get("w2").history[0].by,"you");
});

test("The live region announces every new question once even from the same worker",async()=>{
  const crew=new Crew(run), mount=dom();
  const {createLayer}=await import("../ui/live.js");
  const layer=createLayer(mount), voice=mount.find("crew-voice");
  const ask=(seq,id,text)=>crew.message(msg(seq,id,"lead","question",text));
  ask(1,"w1","First?");
  layer.render(crew.view());
  assert.match(voice.textContent,/First/);
  ask(2,"w1","Second?");
  layer.render(crew.view());
  assert.match(voice.textContent,/Second/);
  const second=voice.textContent;
  ask(3,"w1","Second?");
  layer.render(crew.view());
  assert.notEqual(voice.textContent,second);
  ask(4,"w1","Fourth?");
  ask(5,"w2","Fifth?");
  layer.render(crew.view());
  const batch=voice.textContent;
  assert.match(batch,/Fourth.*Fifth/);
  crew.message(msg(6,"lead","w1","answer","Yes",{re:1}));
  layer.render(crew.view());
  assert.equal(voice.textContent,batch);
  assert.match(mount.find("crew-ask").textContent,/Second/);
});

test("Every open question has its own draft and reply until answered by sequence",async()=>{
  const crew=new Crew(run), mount=dom();
  const {createLayer}=await import("../ui/live.js");
  const replies=[];
  const layer=createLayer(mount,{reply:async(id,text,re)=>{replies.push([id,text,re]);crew.replied(id,re,text,3);}});
  const ask=seq=>crew.message(msg(seq,"w1","lead","question","Choice "+seq+"?"));
  ask(1);
  layer.render(crew.view());
  mount.find("crew-ask").children.at(-1).onclick();
  mount.find("crew-reply").children[0].value="First answer";
  ask(2);
  layer.render(crew.view());
  assert.deepEqual(crew.view().questions.map(w=>w.question.seq),[1,2]);
  assert.match(mount.find("crew-ask").textContent,/Choice 1\?.*\+1 more/);
  const [first,second]=mount.all("crew-reply");
  assert.equal(first.children[0].value,"First answer");
  second.children[0].value="Second answer";
  await second.onsubmit({preventDefault(){}});
  assert.deepEqual(replies,[["w1","Second answer",2]]);
  crew.message(msg(3,"lead","w1","answer","Second answer",{re:2}));
  layer.render(crew.view());
  assert.equal(crew.workers.get("w1").state,"waiting");
  assert.equal(mount.find("crew-ask").hidden,false);
  assert.deepEqual(mount.all("crew-reply"),[first]);
  crew.message(msg(4,"lead","w1","answer","First answer",{re:1}));
  layer.render(crew.view());
  assert.equal(crew.workers.get("w1").state,"working");
  assert.equal(mount.find("crew-ask").hidden,true);
  assert.equal(mount.find("crew-draft").children[0].value,"First answer");
});

test("A lead answer parks the draft without sending another answer or focusing Close",async()=>{
  const crew=new Crew(run), mount=dom();
  const {createLayer}=await import("../ui/live.js");
  const replies=[], notes=[];
  const layer=createLayer(mount,{reply:(...args)=>replies.push(args)});
  const render=()=>layer.render({...crew.view(),lead:{own:true}});
  crew.message(msg(1,"w1","lead","question","Keep it?"));
  render();
  mount.find("crew-ask").children.at(-1).onclick();
  const field=mount.find("crew-reply").children[0];
  field.value="Yes, keep";field.oninput();
  const form=mount.find("crew-reply")
  let submits=0
  form.requestSubmit=()=>submits++
  const enter=repeat=>field.onkeydown({key:"Enter",repeat,preventDefault(){}})
  enter(false)
  enter(true)
  assert.equal(submits,1)
  crew.message(msg(2,"lead","w1","answer","Keep it.",{re:1}));
  await form.onsubmit({preventDefault(){}})
  assert.deepEqual(replies,[],"A stale form sent a second answer before the next frame")
  render();
  assert.ok(document.activeElement===mount.find("crew-card"));
  const draft=mount.find("crew-draft");
  assert.match(draft.textContent,/already answered/i);
  assert.match(draft.textContent,/note to orchestrator/i);
  assert.equal(draft.children[0].value,"Yes, keep");
  assert.deepEqual(replies,[]);
  layer.close();layer.show("w1");
  assert.equal(mount.find("crew-draft").children[0].value,"Yes, keep");
  await draft.onsubmit({preventDefault(){}});
  assert.equal(draft.children[0].value,"Yes, keep","A busy lead leaves the draft intact");
  const {promise,resolve}=Promise.withResolvers()
  document.addEventListener("fern-note",({detail})=>{
    notes.push(detail)
    detail.delivery=promise
  })
  const sending=draft.onsubmit({preventDefault(){}})
  await draft.onsubmit({preventDefault(){}})
  assert.equal(notes.length,1)
  assert.equal(field.value,"Yes, keep")
  assert.ok(field.readOnly)
  assert.deepEqual(replies,[]);
  assert.equal(notes[0].run,run);
  assert.match(notes[0].text,/w1.*#1[^]*Yes, keep/);
  resolve("sent")
  await sending
  assert.equal(mount.find("crew-draft"),undefined);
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

function dom(){
  const {node}=fakeDom();
  return node("crew");
}

test("Worker cards keep the whole question and its last line live and on replay",async()=>{
  const {createLayer}=await import("../ui/live.js");
  const text="  Which file?\n"+"🌿".repeat(50000)+"\nFinal line\n";
  for(const replay of [false,true]){
    const mount=dom(),layer=createLayer(mount),crew=new Crew(run);
    crew.message(msg(1,"w1","lead","question",text),{replay});
    layer.render(crew.view());
    mount.find("crew-ask").children.at(-1).onclick();
    const quote=mount.find("crew-quote").textContent;
    assert.equal(quote.length,text.length);
    assert.equal(quote,text);
    assert.ok(mount.find("crew-history").textContent.includes(text));
  }
});

test("Worker cards show the reported effort source even when two routes use the same effort",async()=>{
  const mount=dom();
  const {createLayer}=await import("../ui/live.js");
  const layer=createLayer(mount,{}),crew=new Crew(run);
  crew.row({event:{run_id:run,agent_id:"w1",kind:"agent_start",seq:1}});
  for(const source of ["explicit","default","climbed",null]){
    crew.row({agent:{run_id:run,agent_id:"w1",effort:"high",effort_source:source}});
    crew.row({agent:{run_id:run,agent_id:"w1",title:"Edited title"}});
    layer.render(crew.view());
    layer.show("w1");
    assert.ok(mount.find("crew-who").textContent.includes(source?"high ("+source+")":"high · w1"));
    layer.close();
  }
});

test("Only protocol addresses use lead in the live layer",async()=>{
  const mount=dom(), crew=new Crew(run);
  const {createLayer}=await import("../ui/live.js");
  const layer=createLayer(mount,{flush:()=>false});
  const request=msg(1,"w1","lead","question","Which file?");
  crew.message(request);
  crew.message(msg(2,"lead","w1","note","Checking"));
  layer.render({...crew.view(),lead:{own:true,held:1,waiting:[request]}});
  const head=mount.find("crew-lead"), card=mount.find("crew-card");
  assert.equal(head.find("crew-name").textContent,"Orchestrator");
  assert.equal(head.find("crew-id").textContent,"Orchestrator");
  assert.match(head.find("crew-hit").getAttribute("aria-label"),/^Orchestrator,.*held for the orchestrator/);
  layer.show("lead");
  assert.equal(card.getAttribute("aria-label"),"Orchestrator");
  assert.match(card.textContent,/Held for the orchestrator/);
  const send=card.find("crew-part").children.at(-1);
  assert.equal(send.textContent,"Send to the orchestrator now");
  send.onclick();
  assert.match(send.textContent,/orchestrator is busy/);
  layer.show("w1");
  assert.match(card.find("crew-history").textContent,/Orchestrator · Note/);
  assert.doesNotMatch(mount.textContent,/\blead\b/i);
});

test("Replay keeps finished replies in the orchestrator card and only active workers on stage",async()=>{
  const {createLayer}=await import("../ui/live.js");
  const mount=dom(), crew=new Crew(run), layer=createLayer(mount);
  const render=()=>layer.render(crew.view());
  const stage=()=>mount.all("crew-node").map(n=>n.dataset.id);
  const agent={run_id:run,agent_id:"w1",specialist:"researcher",access:"full"};
  crew.row({agent});render();
  assert.ok(mount.hidden);
  crew.row({event:{...agent,kind:"agent_start",seq:1}});render();
  assert.deepEqual(stage(),["lead","w1"]);
  crew.row({worker_state:{...agent,state:"waiting",reason:"Build"}});render();
  assert.deepEqual(stage(),["lead","w1"])
  assert.equal(mount.find("crew-ask").hidden,true)
  assert.match(mount.all("crew-hit")[1].getAttribute("aria-label"),/Build/)
  crew.message(msg(2,"w1","lead","question","Ready?"),{replay:true});render();
  assert.equal(crew.row({worker_state:{...agent,state:"working",ts_ms:Number.MAX_SAFE_INTEGER}}),null)
  assert.equal(crew.worker("w1").state,"waiting")
  assert.deepEqual(stage(),["lead","w1"]);
  const hit=mount.all("crew-hit")[1];hit.focus();
  crew.message(msg(3,"w1","lead","done","Completed review",{status:"idle"}),{replay:true});
  crew.message(msg(4,"w2","lead","done","Stopped early",{status:"stopped"}),{replay:true});
  crew.message(msg(5,"w3","lead","done","Build failed",{status:"failed"}),{replay:true});
  render();
  assert.deepEqual(stage(),["lead"]);
  assert.equal(document.activeElement,mount.find("crew-hit"));
  assert.equal(mount.find("crew-pulse"),undefined);
  assert.equal(mount.find("crew-span"),undefined);
  assert.doesNotMatch(mount.find("crew-caption").textContent,/full|waiting|done|stopped|failed/);
  layer.show("lead");
  assert.match(mount.find("crew-card").textContent,/Finished/);
  const links=mount.find("crew-finished").all("crew-row-link");
  assert.deepEqual(links.map(n=>n.dataset.state),["failed","stopped","done"]);
  links[2].onclick();
  assert.equal(layer.open,"w1");
  assert.equal(mount.find("crew-quote").textContent,"Completed review");
  assert.match(mount.find("crew-history").textContent,/Ready.*Completed review/);
  layer.close(true);
  assert.equal(document.activeElement,mount.find("crew-hit"));
  crew.row({event:{...agent,kind:"agent_start",seq:6}});render();
  assert.deepEqual(stage(),["lead","w1"]);
  layer.show("lead");
  assert.equal(mount.find("crew-finished").all("crew-row-link").length,2);
  layer.show("w1");
  assert.match(mount.find("crew-history").textContent,/Completed review/);
});

test("The layer shows the orchestrator, active workers, a failure and the open question",async()=>{
  const mount=dom();
  const {createLayer,density,statusLine,monogram}=await import("../ui/live.js");
  const replies=[];
  const layer=createLayer(mount,{reply:async(...args)=>{replies.push(args);}});
  const crew=new Crew(run);
  feed(crew);
  layer.render({...crew.view(),lead:{state:"working",model:"Opus 5.5",held:0,waiting:[]}});
  assert.equal(mount.hidden,false);
  const nodes=mount.find("crew-row").children;
  assert.deepEqual(nodes.map(n=>n.dataset.id),["lead","w2","w3","w4","w5","w6","w7","w8","w9","w10"]);
  assert.deepEqual(nodes.map(n=>n.dataset.state),["working","working","failed","working","waiting","working","working","working","working","working"]);
  assert.deepEqual(nodes.map(n=>n.dataset.family),["lead","gpt","sonnet","opus","gemini","fable","sonnet","haiku","opus","gpt"]);
  assert.equal(nodes[1].find("crew-full").hidden,false);
  assert.equal(nodes[2].find("crew-full").hidden,true);
  layer.show("lead");
  const finished=mount.find("crew-finished").find("crew-row-link");
  assert.match(finished.textContent,/w1 · Researcher.*Haiku 5\.5.*done.*1\/3/);
  finished.onclick();
  assert.match(mount.find("crew-quote").textContent,/Two helpers are unused/);
  layer.close();
  assert.equal(mount.dataset.density,"dots");
  for(const worker of nodes.slice(1)){
    const id=worker.find("crew-id").textContent;
    assert.ok(worker.find("crew-hit").getAttribute("aria-label").includes(id),"Missing compact ID "+id);
  }
  assert.equal(density(730,3),"full");
  assert.equal(density(564,4),"short");
  // The question waits beside the composer with its Reply control.
  const ask=mount.find("crew-ask");
  assert.equal(ask.hidden,false);
  assert.match(ask.textContent,/^Analyst asks.*Which palette should the chart use\?.*Reply$/);
  ask.children.at(-1).onclick();
  assert.equal(layer.open,"w5");
  const card=mount.find("crew-card");
  assert.equal(card.hidden,false);
  const form=card.find("crew-reply");
  const field=form.children[0];
  assert.equal(globalThis.document.activeElement,field);
  field.value="Use the crew colors.";
  await form.onsubmit({preventDefault(){}});
  assert.deepEqual(replies,[["w5","Use the crew colors.",23]]);
  assert.equal(field.value,"");
  layer.close();
  assert.equal(card.hidden,true);
  // A worker with nothing to say still shows what it is doing.
  assert.equal(statusLine({state:"working",say:"",step:"",title:"Fix the helper"}),"Fix the helper");
  assert.equal(statusLine({state:"waiting",question:{text:"Which one?"}}),"Asks: Which one?");
  assert.equal(monogram("Écrivain"),"É");
  // No workers, no layer.
  layer.render({workers:[],starting:[],questions:[],lead:{}});
  assert.equal(mount.hidden,true);
});

test("Crowded rows keep active workers, open questions, full access and distinct names",async()=>{
  const {createLayer}=await import("../ui/live.js");
  const mount=dom(), crew=new Crew(run), layer=createLayer(mount);
  for(let n=1;n<=11;n++){
    const agent={run_id:run,agent_id:"w"+n,specialist:"reviewer",access:n===2?"full":null};
    crew.row({agent});
    crew.row({event:{...agent,kind:"agent_start",seq:n}});
  }
  crew.message(msg(12,"w1","lead","question","Ship?"));
  layer.render(crew.view());
  const nodes=mount.all("crew-node");
  assert.equal(nodes.length,12);
  for(let i=1;i<=11;i++){
    assert.equal(nodes[i].dataset.id,"w"+i);
    assert.match(nodes[i].find("crew-hit").getAttribute("aria-label"),new RegExp("w"+i+"\\b"));
    assert.ok(nodes[i].find("crew-name").textContent.includes("w"+i));
  }
  assert.match(mount.find("crew-ask").textContent,/w1/);
  assert.match(mount.find("crew-caption").textContent,/! full/);
  crew.message(msg(13,"w2","lead","done","Finished",{status:"idle"}));
  crew.message(msg(14,"w3","lead","done","Failure",{status:"failed"}));
  layer.render(crew.view());
  assert.ok(!mount.all("crew-node").some(node=>node.dataset.id==="w2"));
  assert.ok(mount.all("crew-node").some(node=>node.dataset.id==="w3"));
  assert.equal(mount.find("crew-more"),undefined);
});

test("Folding reserves the count and keeps warnings, questions and the focused worker",async()=>{
  const {visible}=await import("../ui/live.js");
  const many=Array.from({length:14},(_,n)=>({id:"w"+(n+1),state:"working"}));
  many[0].full=true;
  many[1].state="waiting";
  many[2].question={seq:10};
  many[13].state="failed";
  const {shown,hidden}=visible(many,11,w=>w.id==="w4");
  assert.deepEqual(ids(shown),["w1","w2","w3","w4","w9","w10","w11","w12","w13","w14"]);
  assert.deepEqual(ids(hidden),["w5","w6","w7","w8"]);
});

test("A start shows a new seat until the worker joins",async()=>{
  const mount=dom();
  const {createLayer}=await import("../ui/live.js");
  const layer=createLayer(mount);
  const crew=new Crew(run);
  crew.call(fixture.chat[0].item);
  crew.call(fixture.chat[1].item);
  layer.render({...crew.view(),lead:{state:"working"}});
  const seat=mount.find("crew-ghost");
  assert.equal(seat.dataset.state,"starting");
  assert.equal(seat.find("crew-say").textContent,"Survey the slug helpers");
  crew.call(fixture.chat[2].item);
  layer.render({...crew.view(),lead:{state:"working"}});
  assert.equal(mount.find("crew-ghost"),undefined);
  assert.deepEqual(mount.find("crew-row").children.map(n=>n.dataset.id),["lead","w1"]);
});

test("Escalating a peer question clears its peer status and preserves a completed attempt",()=>{
  const crew=new Crew(run)
  const agent={agent_id:"w1",run_id:run}
  crew.row({event:{...agent,kind:"agent_start",seq:1}})
  const ask=seq=>crew.message(msg(seq,"w1","w2","question","Ready?"))
  const escalate=seq=>crew.message(msg(seq+1,"w1","lead","question","Ready?",{escalated_from:seq}))
  ask(2)
  const worker=crew.worker("w1")
  assert.equal(worker.peerQuestion,2)
  escalate(2)
  assert.equal(worker.peerQuestion,null)
  assert.equal(worker.question.seq,3)
  ask(4)
  crew.message(msg(5,"w1","lead","done","Done",{status:"idle"}))
  const end=worker.end
  crew.message(msg(6,"w1","lead","question","Ready?",{escalated_from:4}))
  assert.equal(worker.end,end)
  assert.equal(worker.state,"done")
  assert.equal(worker.reply.text,"Done")
  assert.equal(worker.question.seq,6)
})

test("A worker's accessible name announces its state once",async()=>{
  const {label}=await import("../ui/live.js")
  const worker={name:"Coder",state:"working"}
  assert.equal(label(worker),"Coder, Working")
  assert.equal(label({...worker,say:"Checking tests"}),"Coder, working, Checking tests")
  assert.equal(label({...worker,state:"waiting",reason:"Waiting for tests"}),"Coder, Waiting for tests")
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
