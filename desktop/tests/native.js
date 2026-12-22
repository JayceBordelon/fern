// Loaded in place of the offline suite by build-fixture.py --native.
async function nativeSuite(){
  const invoke=window.__TAURI__.core.invoke;
  const log=(type,data)=>invoke("native_event",{event:{type,data,at:Date.now()}});
  const harness=await log("start");
  const model={claude:"claude-opus-5-6",codex:"gpt-6.3-astra",agy:"gemini-4-neon"}[harness];
  const messages=[],pending=new Map(),received=new Set(),states=new Set(),pulses=[];
  const take=async name=>{
    await log("dom",{name,html:$("chat").outerHTML});
    await invoke("fixture_snapshot",{name});
  };
  await until("composer initialization",()=>$("message")?.onkeydown);
  for(const event of ["live-row","live-connection","live-msg","live-mail"]){
    await window.__TAURI__.event.listen(event,({payload})=>{
      void log(event,payload);
      if(event==="live-msg")messages.push(payload.msg);
    });
  }
  document.addEventListener("fern-chat",({detail:m})=>{
    if(m.type!=="delta")void log("chat",m);
  });
  document.addEventListener("fern-deliver",({detail})=>{
    if(detail.id)pending.set(detail.id,detail.text);
  });
  document.addEventListener("fern-delivery",({detail:{id,result}})=>{
    if(!pending.has(id))return;
    const text=pending.get(id);
    void log("delivery",{id,result,text});
    if(result==="sent"||result==="steered")
      for(const [,seq] of text.matchAll(/ · #(\d+)\n/g))received.add(Number(seq));
  });
  new MutationObserver(records=>{
    for(const row of records)for(const node of row.addedNodes){
      if(node.matches?.(".crew-pulse,.crew-span")){
        pulses.push(node.dataset.kind||"span");
        void log("pulse",{...node.dataset});
      }
    }
    for(const node of workers()){
      const state=node.dataset.id+" "+node.dataset.state;
      if(!states.has(state)&&visible(node)){
        states.add(state);
        void log("state",state);
      }
    }
  }).observe($("crew"),{childList:true,subtree:true,attributeFilter:["data-state"]});
  const wait=(label,test,limit=120000)=>until(label,()=>{
    if(!$("chat-error").hidden)throw Error($("chat-error").textContent);
    return test();
  },limit);
  try{
    $("settings").click();
    $("model").value=model;
    $("model").dispatchEvent(new Event("change",{bubbles:true}));
    $("preferences").close();
    check($("model").value===model,"model selected");
    await send("Reply with exactly CANOPY_READY. No tools or workers in this turn.");
    await wait("first response",()=>idle()&&all(".assistant").some(n=>n.textContent.includes("CANOPY_READY")));
    await log("turn",1);
    await send(`Run this isolated Fern Desktop acceptance exercise. Use the fern MCP worker_start tool exactly twice, sequentially, without waiting for completion. No other tools, no retries or subagents. For BOTH use task implement, workspace own, full_access false. Pass the prompts verbatim.
1. Title Pine, model claude-haiku-5-5, effort low. Prompt: "Write PINE to pine.txt in your own working directory using Write. No other files. Reply PINE_OK. If you receive a peer note, just acknowledge it with PINE_READ. No delegation or commits."
2. Title Iris, model gpt-6-luna, OMIT effort. Replace w1 below with Pine's returned worker ID if different. Prompt: "First use tell_worker to send w1 a note with text IRIS_MAIL. Then call tell_lead with kind question and text Which token for iris.txt? End this turn immediately after asking. On the person's answer, write ONLY their token to iris.txt in your own working directory and reply IRIS_OK. No other files, delegation or commits."
Respond STARTED once both launch. You are observing only. The human exclusively answers Iris in the app. Never answer or send anything to workers, even if a delivery asks you to. On each incoming message report only its sequence number(s). Never start another worker.`);
    await log("turn",2);
    const question=()=>messages.find(m=>m.kind==="question"&&m.to==="lead");
    await wait("worker question",()=>question()&&visible(document.querySelector(".crew-ask button")));
    document.querySelector(".crew-ask button").click();
    const field=document.querySelector(".crew-reply textarea");
    check(visible(field),"direct reply");
    await wait("question receipt",()=>received.has(question().seq));
    await take("question");
    field.value="LILAC-718";
    field.dispatchEvent(new Event("input",{bubbles:true}));
    field.form.requestSubmit();
    await wait("person's answer",()=>messages.some(m=>m.by==="user"&&m.re===question().seq),30000);
    key("Escape");
    const done=()=>messages.filter(m=>m.kind==="done"&&m.status==="idle"&&received.has(m.seq));
    await wait("both completions and peer copy",()=>idle()&&new Set(done().map(m=>m.from)).size===2&&
      messages.some(m=>m.kind==="note"&&m.to==="lead"&&m.text.includes("IRIS_MAIL")&&received.has(m.seq))&&
      workers().length===2&&workers().every(n=>n.dataset.state==="done"));
    await pause(800);
    for(const node of workers()){
      node.querySelector(".crew-hit").click();
      const heading=document.querySelector(".crew-who").textContent;
      await log("card",{id:node.dataset.id,heading});
      check(/\((explicit|default)\)/.test(heading),"effort source");
      key("Escape");
    }
    check(states.has(question().from+" waiting"),"waiting state");
    check(pulses.includes("span")||["start","answer","done"].every(kind=>pulses.includes(kind)),"visible pulses");
    check(!results.errors.length,"no page errors");
  }finally{
    await take("final");
  }
}
