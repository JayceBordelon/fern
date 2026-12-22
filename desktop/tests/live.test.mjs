import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {test} from "node:test";
import {fakeDom} from "./fake-dom.mjs";

// The real controller, with the Tauri bridge and the chat replaced by recorders.
test("A chat's lead gets its own run's messages once and in order, and never another run's",async t=>{
  const {node}=fakeDom();
  const events={}, calls=[], delivered=[], store=new Map();
  let accepting=true;
  globalThis.window={fernPalette:JSON.parse(readFileSync(new URL("../../cli/assets/palette.json",import.meta.url))),
    __TAURI__:{event:{listen:async(name,f)=>{events[name]=f;}},core:{invoke:async(name,args)=>{calls.push([name,args]);
      if(name==="live_reply"){
        // The daemon can publish the answer before the RPC returns.
        events["live-msg"]({payload:{run:args.run,msg:msg(11,"lead","answer",args.message,{to:args.worker,re:args.re})}});
        return 11;
      }}}}};
  globalThis.localStorage={getItem:k=>store.get(k)??null,setItem:(k,v)=>store.set(k,v)};
  globalThis.requestAnimationFrame=f=>setTimeout(f,0);
  node("model").value="claude-opus-5-5";
  // Like chat.js, accept a delivery only when the turn can take it.
  document.addEventListener("fern-deliver",({detail})=>{
    if(!accepting)return;
    delivered.push(detail);
    detail.id="d"+delivered.length;
  });
  const fire=(type,detail)=>document.dispatchEvent(new CustomEvent(type,{detail}));
  const tick=()=>new Promise(resolve=>setTimeout(resolve,5));
  const A="r"+"a".repeat(32), B="r"+"b".repeat(32);
  const msg=(seq,from,kind,text,extra={})=>({seq,from,to:"lead",kind,text,re:null,status:null,ts_ms:1797886900000,...extra});
  const coder=run=>{
    events["live-row"]({payload:{agent:{run_id:run,agent_id:"w2",specialist:"coder",model:"gpt-6.3-astra"}}});
  };

  await import("../ui/app.js");
  t.after(()=>fire("fern-follow",""));
  fire("fern-scope",{attach:""});
  await tick();
  fire("fern-chat",{type:"ready",run:A,key:1});
  fire("fern-follow",A);
  await tick();
  assert.deepEqual(calls.at(-1),["follow",{run:A}]);
  events["live-connection"]({payload:{run:A,status:"live"}});
  const message=payload=>{
    events["live-msg"]({payload});
    events["live-mail"]({payload});
    if(payload.replay)events["live-mail"]({payload:{run:payload.run,status:"live"}});
  };
  const confirm=(index,result)=>fire("fern-delivery",{id:delivered[index].id,result});
  // The roster alone cannot cause a duplicate delivery. Only the mailbox feeds the lead.
  events["live-msg"]({payload:{run:A,replay:true,msg:msg(4,"w2","note","Old news")}});
  events["live-mail"]({payload:{run:A,status:"live"}});
  coder(A);
  events["live-row"]({payload:{event:{run_id:A,agent_id:"w2",kind:"agent_start",seq:5}}});
  message({run:A,replay:false,msg:msg(9,"w2","question","Keep the signature?")});
  await tick();
  assert.equal(delivered.length,1);
  assert.equal(delivered[0].run,A);
  assert.equal(delivered[0].label,"For the orchestrator: Coder’s question");
  assert.match(delivered[0].text,/^Fern relayed a message from a worker in this run\.\n\nw2 · Coder · Astra 6\.3 · question · #9\nKeep the signature\?\n/);
  assert.doesNotMatch(delivered[0].text,/Old news/);
  assert.equal(store.has("fern.lead.v1"),false);
  confirm(0,"steered");
  assert.deepEqual(JSON.parse(store.get("fern.lead.v1")),[{run:A,seq:9,gaps:[],lastNote:null,answered:[],reported:[]}])
  assert.equal(node("crew").hidden,false);
  assert.match(node("crew").find("crew-ask").textContent,/^Coder asks/);

  // Another run's traffic never reaches this lead, even while the layer shows that run.
  message({run:B,replay:false,msg:msg(10,"w1","question","Wrong run")});
  fire("fern-follow",B);
  await tick();
  assert.deepEqual(calls.at(-1),["follow",{run:B}]);
  message({run:B,replay:false,msg:msg(11,"w1","question","A console session's lead")});
  await tick();
  assert.equal(delivered.length,1);

  // Back on its own run, the chat resumes after what it delivered.
  accepting=false;
  fire("fern-follow",A);
  await tick();
  coder(A);
  message({run:A,replay:true,msg:msg(9,"w2","question","Keep the signature?")});
  events["live-connection"]({payload:{run:A,status:"live"}});
  await tick();
  // The person answers a new, held question from the layer.
  message({run:A,replay:false,msg:msg(10,"w2","question","Which branch?")});
  await tick();
  node("crew").find("crew-ask").children.at(-1).onclick();
  // Delivery to the lead did not answer #9. Reply to the held question explicitly.
  const forms=node("crew").all("crew-reply");
  assert.equal(forms.length,2);
  const form=forms.find(f=>f.children[0].getAttribute("aria-label").endsWith("#10"));
  assert.ok(form);
  form.children[0].value="Keep it.";
  await form.onsubmit({preventDefault(){}});
  assert.deepEqual(calls.at(-1),["live_reply",{run:A,worker:"w2",message:"Keep it.",re:10}]);
  await tick();
  assert.equal(node("crew").find("crew-ask").hidden,false);
  assert.match(node("crew").find("crew-ask").textContent,/Keep the signature/);
  assert.equal(node("crew").all("crew-reply").length,1);
  message({run:A,replay:true,msg:msg(12,"w2","done","Kept it.",{status:"idle"})});
  await tick();
  assert.equal(delivered.length,1);
  assert.equal(node("crew").find("crew-ask").hidden,true);
  // A retry reconnects the same lead. Its pending mail and the person's answer stay together.
  fire("fern-chat",{type:"closed",key:1,retrying:true});
  fire("fern-chat",{type:"ready",key:2,run:A});
  fire("fern-follow",A);
  await tick();
  accepting=true;
  fire("fern-chat",{type:"done",status:"completed",key:2});
  await tick();
  assert.equal(delivered.length,2);
  assert.doesNotMatch(delivered[1].text,/Which branch|Answer with worker_send/);
  assert.match(delivered[1].text,/w2 · Coder · Astra 6\.3 · done \(idle\) · #12\nKept it\.\n\nThe user answered question #10 from w2 · Coder · Astra 6\.3 directly in Fern: Keep it\.$/);
  assert.equal(JSON.parse(store.get("fern.lead.v1"))[0].seq,9);

  // The turn this started names the worker beside the model, and opens it.
  const line=document.createElement("div");
  line.className="identity-line";
  node("messages").append(line);
  fire("fern-chat",{type:"sent",turn:"t2",key:2});
  await tick();
  confirm(1,"sent");await tick();
  assert.equal(JSON.parse(store.get("fern.lead.v1"))[0].seq,12);
  const credit=line.find("crew-cause");
  assert.equal(credit.textContent,"Coder finished");
  assert.equal(credit.dataset.family,"gpt");
  credit.onclick();
  assert.equal(node("crew").find("crew-card").hidden,false);

  const history=node("crew").find("crew-history");
  assert.equal(history.textContent.split("Keep it.").length,2);
  assert.equal(history.all("crew-msg-head").filter(head=>head.children[0].textContent==="You · Answer").length,1);

  // A closed chat is no lead.
  fire("fern-chat",{type:"closed",key:2});
  message({run:A,replay:false,msg:msg(13,"w2","question","Anyone?")});
  await tick();
  assert.equal(delivered.length,2);
});
