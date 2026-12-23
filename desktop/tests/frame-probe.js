// Test-only substitute for the daemon's run stream. The Rust chat is unchanged.
// It sends roster rows only, so no worker message ever reaches the fixture's lead.
// With window.realCrew the page follows the daemon's own stream instead.
const listeners={},real=window.__TAURI__;
let run="",sequence=0;
const agents=[["tester","gpt-6.3-astra","Verify whitespace cases"],["coder","claude-opus-5-5","Inspect slug helper"],["analyst","gemini-4-neon","Review edge cases"]];
let workers=[];
export const probeBridge={
  event:{listen:async(name,f)=>{
    listeners[name]=f;
    await real.event.listen(name,event=>{if(window.realCrew)f(event);});
  }},
  core:{invoke:async(name,args)=>{
    if(name!=="follow")return real.core.invoke(name,args);
    if(window.realCrew){run="";return real.core.invoke(name,args);}
    run=args.run;sequence=0;workers=[];
    if(!run)return;
    listeners["live-connection"]({payload:{run,status:"connecting"}});
    workers=agents.map((a,i)=>({run,id:"w"+(i+1)}));
    const send=(id,kind,obj)=>listeners["live-row"]({payload:{[kind]:{run_id:run,agent_id:id,...obj}}});
    agents.forEach(([specialist,model,title],i)=>{
      const {id}=workers[i];
      send(id,"agent",{specialist,model,title,effort:"xhigh"});
      send(id,"event",{seq:++sequence,kind:"agent_start",ts_ms:Date.now()});
      send(id,"event",{seq:++sequence,kind:"usage",estimated_usd:.004*(i+1)});
      send(id,"milestone",{done:i,total:3,label:["Review fixtures","Check spacing","Report findings"][i]});
      send(id,"speech",{text:["Testing three cases","Reading the helper","Reviewed edge cases"][i],ts_ms:Date.now()});
    });
    listeners["live-connection"]({payload:{run,status:"live"}});
    const token=run, deltas=[];
    let start,prev;
    function sample(ms){
      if(token!==run)return;
      start??=ms;
      if(prev)deltas.push(ms-prev);
      prev=ms;
      if(ms-start<5300){requestAnimationFrame(sample);return;}
      const sorted=deltas.sort((a,b)=>a-b);
      const percentile=n=>sorted[Math.floor(n*sorted.length)]?.toFixed(1);
      const stats=document.createElement("div");
      stats.className="frame-stats";
      const visible=document.querySelectorAll("#tree .node[data-state]:not([data-key=lead])").length
      stats.textContent="Fixture · "+visible+" agents · "+deltas.length+" intervals · median "+percentile(.5)+" ms · p95 "+percentile(.95)+" ms · over 50 ms "+deltas.filter(n=>n>50).length;
      document.getElementById("messages").append(stats);
      setTimeout(()=>{
        if(token!==run)return;
        for(const {id} of workers)send(id,"event",{seq:++sequence,kind:"agent_end",ok:true,ts_ms:Date.now()});
        workers=[];
      },5500);
    }
    requestAnimationFrame(sample);
  }}
};
