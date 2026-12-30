// A match is an offer, never consent. The original draft stays separate from the wire message.
const node=(tag,text="")=>{const el=document.createElement(tag);el.textContent=text;return el;};
const fingerprint=item=>JSON.stringify([item.id,item.text]);
export function initRecall({mount,request,recipient,transcript,stats}){
  const included=new Set();
  let revision=0, timer, offer=null;
  function clear(){
    revision++;clearTimeout(timer);offer=null;
    mount.hidden=true;mount.replaceChildren();
  }
  function reset(){clear();included.clear();stats.replaceChildren();}
  function draft(text){
    clear();
    const ticket=revision;
    if(text.trim().length<3||text.length>12000)return;
    timer=setTimeout(()=>void lookup(ticket,text),220);
  }
  async function lookup(ticket,text){
    let found;
    try{found=await request({op:"recall",query:text,stage:"chat"});}catch{return;}
    if(ticket!==revision||!found?.recall||!found.items?.length)return;
    const items=found.items.filter(item=>!included.has(fingerprint(item))&&!text.includes(item.text));
    if(!items.length)return;
    const summary=node("summary"),group=node("details"),choices=[];
    const refresh=()=>{
      const chosen=choices.filter(({box})=>box.checked);
      const cost=chosen.reduce((sum,{item})=>sum+item.tokens,offer.overhead);
      summary.textContent=chosen.length?"Using "+chosen.length+" saved "+(chosen.length===1?"note":"notes")+" · ~"+cost+" tokens":
        "Fern recalled "+items.length+(items.length===1?" note":" notes")+" · Review";
    };
    const overhead=Math.max(0,found.tokens-found.items.reduce((sum,item)=>sum+item.tokens,0));
    const who=recipient();
    offer={text,choices,overhead,who,heading:found.heading};
    group.append(summary,node("small","Only checked notes go to "+who+" with this message."));
    for(const item of items){
      const box=node("input"),label=node("label"),copy=node("span",item.text);
      box.type="checkbox";box.onchange=refresh;
      choices.push({box,item});
      copy.append(node("small",[...(item.why||[]),item.source?.kind==="learned"?"Confirmed correction":"Saved by "+(item.source?.author||"you"),
        ...(item.overrides||[]).map(old=>"Overrides “"+old+"”"),item.scope==="everywhere"?"All workspaces":"This workspace","~"+item.tokens+" tokens"].join(" · ")));
      label.append(box,copy);group.append(label);
    }
    refresh();mount.replaceChildren(group);mount.hidden=false;
  }
  // Re-read selected notes at the boundary in case another window edited or disabled one.
  async function prepare(text){
    const current=offer;
    if(!current||text!==current.text)return null;
    const selected=current.choices.filter(c=>c.box.checked).map(c=>c.item);
    if(!selected.length)return {selected,tokens:0,wire:text};
    const check=await request({op:"recall",query:text,stage:"chat"});
    if(current!==offer||current.who!==recipient()||!check.recall||
       selected.some(item=>!check.items.some(now=>fingerprint(now)===fingerprint(item)))){
      throw new Error("The selected notes changed. Review them again before sending.");
    }
    const tokens=selected.reduce((n,item)=>n+item.tokens,current.overhead);
    const wire=text+"\n\n"+check.heading+selected.map(item=>"\n- "+item.text).join("");
    if(tokens>300||new TextEncoder().encode(wire).length>131072)throw new Error("Shorten this message or uncheck a note first.");
    return {selected,tokens,wire};
  }
  function count(outcome,tokens=0){
    void request({op:"impact_record",outcome,tokens}).catch(()=>{});
  }
  function delivered(pick){
    if(!pick)return;
    if(!pick.selected.length){count("skip");return;}
    count("used",pick.tokens);
    const receipt=node("details");receipt.className="note-receipt";
    receipt.append(node("summary","Sent "+pick.selected.length+" saved "+(pick.selected.length===1?"note":"notes")+" · ~"+pick.tokens+" tokens"));
    for(const item of pick.selected){
      included.add(fingerprint(item));
      const row=node("div"),actions=node("div"),reason=node("small",(item.why||[]).join(" · "));
      actions.className="actions";
      for(const kind of ["helpful","unhelpful"]){
        const mark=node("button",kind==="helpful"?"Helpful":"Not helpful");
        mark.type="button";
        mark.onclick=async()=>{
          if(actions.inert)return;
          actions.inert=true;
          try{
            const reply=await request({op:"feedback",id:item.id,kind});
            if(!reply.item)throw new Error();
            actions.textContent=kind==="helpful"?"Marked helpful":"Marked not helpful";
            count(kind);
          }catch{actions.textContent="Couldn’t rate this note. Check Personalization.";}
        };
        actions.append(mark);
      }
      row.append(node("span",item.text),reason,actions);
      receipt.append(row);
    }
    transcript.append(receipt);
  }
  async function summary(){
    stats.replaceChildren();
    try{
      const report=await request({op:"impact"});
      if(!report.learning){stats.textContent="Usage totals are off. Enabling learning keeps daily counts locally for four weeks.";return;}
      const week=report.weeks[0];
      stats.append(node("strong","Last 7 days"));
      if(!week.offered&&!week.helpful&&!week.unhelpful){
        stats.append(node("p","No recall feedback yet."));return;
      }
      stats.append(node("p",week.included+(week.included===1?" message":" messages")+" with notes · "+week.skipped+" skipped · ~"+week.estimated_added_tokens+" added tokens"));
      const ratings=week.helpful+week.unhelpful;
      stats.append(node("p",ratings?week.helpful+" of "+ratings+" rated helpful.":"No ratings yet. Rate a sent note in chat."));
    }catch{stats.textContent="Usage totals unavailable.";}
  }
  return {draft,clear,reset,prepare,delivered,summary};
}
