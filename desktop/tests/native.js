// Loaded in place of the offline suite by build-fixture.py --native.
async function nativeSuite(){
  const invoke=window.__TAURI__.core.invoke;
  const log=(type,data)=>invoke("native_event",{event:{type,data,at:Date.now()}});
  const {harness,firstTool}=await log("start");
  const model={claude:"claude-opus-5-6",codex:"gpt-6.3-astra",agy:"gemini-4-neon"}[harness];
  const messages=[],pending=new Map(),received=new Set(),states=new Set(),pulses=[];
  const take=async name=>{
    await log("dom",{name,html:document.body.outerHTML})
    await invoke("fixture_snapshot",{name});
  };
  const peer=m=>/^w\d+$/.test(m.from)&&/^w\d+$/.test(m.to);
  let frames;
  async function capturePeer(dot){
    const {from,to,kind}=dot.dataset;
    const animation=dot.querySelector(".stalk")?.getAnimations()[0]
    const theme=$("appearance"), original=theme.value;
    const show=mode=>{
      theme.value=mode;
      theme.dispatchEvent(new Event("change",{bubbles:true}));
    };
    const center=node=>{
      const r=node.getBoundingClientRect();
      return r.y+r.height/2
    };
    // Freeze the real flight while WebKit paints the same instant in each theme.
    if(animation){
      const now=animation.effect.getTiming().duration*.41
      for(const part of dot.getAnimations({subtree:true})){
        part.pause()
        part.currentTime=now
      }
    }else check(dot.matches(".flight")&&matchMedia("(prefers-reduced-motion: reduce)").matches,"static peer highlight")
    try{
      await pause(240);
      for(const mode of ["light","dark"]){
        show(mode);
        await pause(80);
        const ends=[from,to].map(id=>workers().find(n=>n.dataset.id===id));
        check(ends.every(n=>visible(n)&&n.classList.contains("lit")),"both peers lit")
        const [a,b]=ends.map(n=>center(n.querySelector(".face")))
        const x=center(dot.querySelector(".stalk"))
        check(Math.min(a,b)<x&&x<Math.max(a,b)&&getComputedStyle(dot).opacity==="1","peer pulse in flight");
        check(document.documentElement.dataset.appearance===mode,"peer theme "+mode);
        await log("peer-frame",{mode,kind,from,to,a,x,b});
        await take("peer-"+mode);
      }
    }finally{
      show(original);
      for(const part of dot.getAnimations({subtree:true}))part.play()
    }
  }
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
      if(node.matches?.(".flight")){
        pulses.push({...node.dataset});
        void log("pulse",{...node.dataset});
        if(!frames&&peer(node.dataset))frames=capturePeer(node).catch(error=>error);
      }
    }
    for(const node of workers()){
      const state=node.dataset.id+" "+node.dataset.state;
      if(!states.has(state)&&visible(node)){
        states.add(state);
        void log("state",state);
      }
    }
  }).observe($("tree"),{childList:true,subtree:true,attributeFilter:["data-state"]})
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
    if(firstTool){
      await send("Test Fern Desktop in this isolated chat. Call Fern's task_queue once with one task of kind quick, title Pine, model claude-haiku-5-5, full_access false and prompt 'Reply PINE_OK only.' Report the result briefly. No retries or other tasks.")
      await wait("first response",()=>idle()&&all(".assistant").length);
      await log("turn",1);
      check(!results.errors.length,"no page errors");
      return;
    }
    await send("Reply with exactly CANOPY_READY. No tools or workers in this turn.");
    await wait("first response",()=>idle()&&all(".assistant").some(n=>n.textContent.includes("CANOPY_READY")));
    await log("turn",1);
    await send(`Run this isolated Fern Desktop acceptance exercise. Use the fern MCP task_queue tool once with exactly two tasks. No retries or subagents. For BOTH use kind implement, workspace own, full_access false. Pass the prompts verbatim.
1. Title Pine, model claude-haiku-5-5, effort low. Prompt: "Write PINE to pine.txt in your own working directory using Write. No other files. Reply PINE_OK. When you get the IRIS_MAIL peer question, use tell_worker to answer its sender once with kind answer, re the question number, text IRIS_ACK. No delegation or commits."
2. Title Iris, model gpt-6-luna, OMIT effort. Prompt: "First call tell_worker to w1 with kind question and text IRIS_MAIL. End this turn immediately. When resumed with IRIS_ACK, call tell_parent with kind question and text Which token for iris.txt? End that turn immediately. On the person's answer, write ONLY their token to iris.txt in your own working directory and reply IRIS_OK. No other files, delegation or commits."
Respond STARTED once queued. When Iris asks for a token, call refer_to_user with the worker id and question sequence. Wait for the person to answer in chat. Relay the exact answer to Iris via worker_send with re. Never start another worker.`)
    await log("turn",2);
    await wait("peer question and answer",()=>messages.some(m=>peer(m)&&m.kind==="answer"));
    check(frames,"visible peer pulse");
    const failure=await frames;
    if(failure)throw failure;
    const question=()=>messages.find(m=>m.kind==="question"&&m.to==="lead"&&!m.escalated_from);
    await wait("worker question",()=>question()&&visible(document.querySelector("#question button")))
    document.querySelector("#question button").click()
    const field=$("message")
    check(visible(field) && document.activeElement===field,"reply in chat")
    await wait("question receipt",()=>received.has(question().seq));
    await take("question");
    field.value="LILAC-718";
    field.dispatchEvent(new Event("input",{bubbles:true}));
    field.form.requestSubmit();
    await wait("person's answer",()=>messages.some(m=>m.from==="lead"&&m.kind==="answer"&&m.re===question().seq),30000)
    const done=()=>messages.filter(m=>m.kind==="done"&&m.status==="idle"&&received.has(m.seq));
    await wait("both completions and peer copies",()=>idle()&&new Set(done().map(m=>m.from)).size===2&&
      messages.filter(peer).every(m=>messages.some(c=>c.copy_of===m.seq&&c.recipient===m.to&&received.has(c.seq)))&&
      workers().length===0);
    const traffic=list=>list.filter(peer).map(m=>[m.from,m.to,m.kind]);
    check(JSON.stringify(traffic(pulses))===JSON.stringify(traffic(messages)),"one flight per peer message");
    // Workers may also send their own progress notes to the Orchestrator.
    const notes=list=>list.filter(m=>m.to==="lead"&&m.kind==="note"&&m.copy_of==null).map(m=>m.from);
    check(JSON.stringify(notes(pulses))===JSON.stringify(notes(messages)),"only original notes travel");
    $("all-done").click()
    for(const id of new Set(done().map(m=>m.from))){
      const entry=workers().find(n=>n.dataset.id===id)
      check(visible(entry),"Finished entry for "+id);
      entry.click();
      const heading=$("card-body").textContent
      await log("card",{id,heading});
      check(/\((explicit|default)\)/.test(heading),"effort source");
      check(["IRIS_MAIL","IRIS_ACK"].every(text=>$("card-body").textContent.includes(text)),"peer history")
      key("Escape");
    }
    check(states.has(question().from+" waiting"),"waiting state");
    check(["brief","answer","done"].every(kind=>pulses.some(p=>p.kind===kind)),"visible pulses")
    check(!results.errors.length,"no page errors");
  }finally{
    await take("final");
  }
}
