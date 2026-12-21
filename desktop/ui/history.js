// This panel never receives message bodies, command strings, screenshots or native credentials.
export function initHistory(request){
  const $=id=>document.getElementById(id);
  const list=$("history-results"), status=$("history-status"), more=$("history-more");
  let epoch=0,after=0,filter="";
  function reset(){
    epoch++;
    after=0;
    list.replaceChildren();
    status.textContent="";
    more.hidden=true;
    $("history-query").value="";
    filter="";
  }
  async function load(append=false){
    const token=++epoch;
    if(!append){
      list.replaceChildren();
      filter=$("history-query").value.trim();
      after=0;
    }
    status.textContent="Loading…";
    more.hidden=true;
    try{
      const data=await request({op:"search",query:filter,after,limit:40});
      if(token!==epoch)return;
      const rows=data.items??data.events??data;
      if(!Array.isArray(rows))throw new Error("Unexpected local history format.");
      const previous=after;
      for(const item of rows){
        const line=document.createElement("li");
        const title=document.createElement("strong"), detail=document.createElement("small");
        title.textContent=[item.kind,item.tool,item.status].filter(Boolean).join(" · ");
        const stamp=item.ts_ms||item.recv_ms;
        detail.textContent=[stamp&&new Date(stamp).toLocaleString(),item.harness,item.model,item.agent_id].filter(Boolean).join(" · ");
        line.append(title,detail);
        list.append(line);
        after=Math.max(after,Number(item.seq)||0);
      }
      more.hidden=rows.length<40||after===previous;
      status.textContent=list.children.length?list.children.length+" events":"No matching activity.";
    }catch(e){if(token===epoch)status.textContent=String(e);}
  }
  $("history-panel").ontoggle=()=>{if($("history-panel").open)void load();};
  $("history-search").onsubmit=e=>{e.preventDefault();void load();};
  more.onclick=()=>void load(true);
  $("history-export").onclick=async()=>{
    const token=++epoch;
    try{
      const result=await request({op:"export",query:$("history-query").value.trim()});
      if(token===epoch)status.textContent=result.cancelled?"Export cancelled.":"Exported "+result.count+" events.";
    }catch(e){if(token===epoch)status.textContent=String(e);}
  };
  $("history-delete").onclick=async()=>{
    const dialog=$("erase-history");
    dialog.returnValue="";
    dialog.onclose=async()=>{
      if(dialog.returnValue!=="erase")return;
      try{await request({op:"delete"}); reset(); await load();}
      catch(e){status.textContent=String(e);}
    };
    dialog.showModal();
  };
  return {reset};
}
