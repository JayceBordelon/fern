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
    if(!row.msg){crew.row(row);continue;}
    if(row.msg.v===1&&row.msg.run===run)pulses.push(...crew.message(row.msg,{replay:!live}));
  }
  return pulses;
}
const ids=list=>list.map(w=>w.id);
const msg=(seq,from,to,kind,text,extra={})=>({v:1,seq,run,from,to,kind,text,re:null,ts_ms:1797886900000+seq,...extra});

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
    "w1>lead note","w2>lead question","lead>w2 answer","lead>* note",
    "w3>lead done","w1>lead done","w5>lead question","w4>lead note"]);
  assert.equal(pulses[4].status,"failed");
  assert.equal(crew.describe("w2"),"w2 · Coder · Astra 6.3");
});

test("Replayed history changes state but never travels, and a final state holds",()=>{
  const crew=new Crew(run);
  const lines=fixture.stream.filter(line=>!line.includes("snapshot"));
  // Without the end of the snapshot, everything is replay.
  assert.deepEqual(feed(crew,["{\"snapshot\":\"begin\"}",...lines]),[]);
  assert.equal(crew.workers.get("w1").state,"done");
  // A late, older question cannot reopen a finished worker.
  assert.deepEqual(crew.message(msg(7,"w1","lead","question","Still there?")),[{from:"w1",to:"lead",kind:"question",status:null}]);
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
  assert.deepEqual(out[2],[{from:"lead",to:"w1",kind:"start",arrive:false}]);
  assert.deepEqual(crew.view().starting,[]);
  assert.deepEqual(out[3],[]);
  assert.deepEqual(out[4],[{from:"lead",to:"w2",kind:"answer"}]);
  // The answer settles the question only once the call succeeds.
  assert.equal(crew.workers.get("w2").state,"working");
  assert.equal(crew.workers.get("w2").question,null);
  assert.deepEqual(out[6],[{from:"lead",to:"*",kind:"note"}]);
  assert.deepEqual(out.slice(7),[[],[],[]]);
  assert.deepEqual(fernTool({text:"mcp__fern__worker_start"}),"worker_start");
  assert.equal(fernTool({text:"fern · worker_send"}),null);
  assert.equal(fernTool({kind:"mcpToolCall",text:"fern · worker_send"}),"worker_send");
  // The daemon publishes the broadcast too. It joins the call's entry instead of repeating it.
  assert.deepEqual(crew.message(msg(11,"lead","*","note","Use pnpm for installs, not npm.")),[]);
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

test("A question and the person's answer make a round trip",()=>{
  const crew=new Crew(run);
  feed(crew,fixture.stream.slice(0,7));
  crew.message(msg(9,"w2","lead","question","Keep the old signature?"));
  assert.equal(crew.workers.get("w2").state,"waiting");
  assert.deepEqual(crew.replied("w2",9,"Keep it."),[{from:"lead",to:"w2",kind:"answer"}]);
  const w2=crew.workers.get("w2");
  assert.equal(w2.state,"working");
  assert.deepEqual(w2.history.map(row=>[row.dir,row.kind,row.by??"",!!row.answered]),
    [["in","question","",true],["out","answer","you",false]]);
  assert.deepEqual(crew.replied("w9",1,"Nobody"),[]);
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
  assert.deepEqual(sent[0][1],[9,8]);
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
  assert.deepEqual(sent.map(([,seqs])=>seqs),[[9,8],[10]]);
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
  inbox.note("The user answered question #9 directly.");
  inbox.add(msg(15,"w2","lead","done","Kept it.",{status:"idle"}));
  inbox.poke();
  assert.match(sent[3][0],/#15\nKept it\.\n\nThe user answered question #9 directly\.$/);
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

test("An urgent wake bypasses recent notes without skipping them on replay",()=>{
  const time=clock(),sent=[];
  let saved;
  const inbox=createInbox({...time,deliver:(text,batch)=>sent.push(batch.map(m=>m.seq)),
    store:(run,seq,state)=>saved={seq,...state}});
  inbox.reset(run);
  inbox.add(msg(1,"w1","lead","note","A"));
  inbox.add(msg(2,"w1","lead","question","Q"));inbox.poke();inbox.finish(1,"sent");
  time.advance(1000);
  const note=msg(3,"w1","lead","note","B"), done=msg(4,"w1","lead","done","D");
  inbox.add(note);inbox.add(done);inbox.poke();inbox.finish(2,"steered");
  assert.deepEqual(sent,[[2,1],[4]]);
  inbox.reset(run,saved);
  assert.ok(inbox.add(note));
  assert.equal(inbox.add(done),false);
  time.advance(HOLD_MS-1001);assert.equal(sent.length,2);
  time.advance(1);assert.deepEqual(sent[2],[3]);
  inbox.finish(3,"sent");
  assert.deepEqual(saved.gaps,[]);
  assert.equal(saved.seq,4);
});

test("A question wakes the lead even behind a full batch of notes",()=>{
  const sent=[];
  const inbox=createInbox({...clock(),deliver:(text,batch)=>sent.push(batch)});
  inbox.reset(run);
  for(let i=1;i<=20;i++)inbox.add(msg(i,"w1","lead","note","x".repeat(6000)));
  inbox.add(msg(21,"w2","lead","question","Urgent"));inbox.poke();
  assert.equal(sent[0][0].seq,21);
  assert.ok(inbox.held().length);
});

test("A long question keeps its last line and travels in a batch of its own",()=>{
  const text="🌿".repeat(50000)+"\nFinal line";
  const sent=[];
  const inbox=createInbox({...clock(),deliver:value=>sent.push(value)});
  inbox.reset(run);
  inbox.add(msg(1,"w1","lead","note","Later"));
  inbox.add(msg(2,"w1","lead","question",text));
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

test("The layer shows the lead, ten workers, their states and the open question",async()=>{
  const mount=dom();
  const {createLayer,density,visible,statusLine,monogram}=await import("../ui/live.js");
  const replies=[];
  const layer=createLayer(mount,{reply:async(...args)=>{replies.push(args);}});
  const crew=new Crew(run);
  feed(crew);
  layer.render({...crew.view(),lead:{state:"working",model:"Opus 5.5",held:0,waiting:[]}});
  assert.equal(mount.hidden,false);
  const nodes=mount.find("crew-row").children;
  assert.deepEqual(nodes.map(n=>n.dataset.id),["lead","w1","w2","w3","w4","w5","w6","w7","w8","w9","w10"]);
  assert.deepEqual(nodes.map(n=>n.dataset.state),["working","done","working","failed","working","waiting","working","working","working","working","working"]);
  assert.deepEqual(nodes.map(n=>n.dataset.family),["lead","haiku","gpt","sonnet","opus","gemini","fable","sonnet","haiku","opus","gpt"]);
  const w1=nodes[1];
  assert.equal(w1.find("crew-name").textContent,"Researcher · Haiku 5.5");
  assert.equal(w1.find("crew-chip").textContent,"1/3");
  assert.match(w1.find("crew-hit").attributes["aria-label"],/^Researcher, Haiku 5\.5, done, 1 of 3, Two helpers are unused/);
  assert.equal(nodes[2].find("crew-full").hidden,false);
  assert.equal(nodes[1].find("crew-full").hidden,true);
  // Ten workers do not fit a line of text each, so only the stem of avatars shows.
  assert.equal(mount.dataset.density,"dots");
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
  // More than ten fold the oldest finished workers into one count, in launch order.
  const many=Array.from({length:14},(_,n)=>({id:"w"+(n+1),state:n<5?"done":"working"}));
  const {shown,folded}=visible(many);
  assert.equal(folded,4);
  assert.deepEqual(ids(shown),["w5","w6","w7","w8","w9","w10","w11","w12","w13","w14"]);
  // No workers, no layer.
  layer.render({workers:[],starting:[],questions:[],lead:{}});
  assert.equal(mount.hidden,true);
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
