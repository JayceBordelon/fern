// Approvals and questions share one box, oldest first. Rust gives requests the same batch mark
// only when they match apart from their IDs. One review can answer those, still one ID at a time.
const SETTLE=400;
// Leave capacity for Stop and any outstanding controls on the native channel.
const BATCH=10;
const titles={edit:"Allow file changes?",command:"Allow this command?",permissions:"Allow this access?",mcp:"Tool request"};

const el=(tag,value="",cls="")=>{
  const node=document.createElement(tag);
  node.textContent=value;
  node.className=cls;
  return node;
};

// A question suggests answers. A form field only takes the ones it lists.
function field(form,q,question){
  const label=el("label",q.question||q.label||q.id);
  const choices=(q.options||[]).map(option=>typeof option==="string"?option:option.label);
  const list=choices.length && !question;
  const input=document.createElement(list?"select":"input");
  input.autocomplete="off";input.required=q.required??true;
  if(list)input.append(new Option("Choose…",""),...choices.map(choice=>new Option(choice,choice)));
  else if(q.type==="integer" || q.type==="number"){
    input.type="number";input.step=q.type==="integer"?"1":"any";
  }
  label.append(input);form.append(label);
  if(question && choices.length){
    const suggestions=el("div","","actions");
    for(const {label:value,description} of q.options){
      const choose=el("button",value);
      choose.type="button";choose.title=description||"";
      choose.onclick=()=>{input.value=value;input.focus();};
      suggestions.append(choose);
    }
    form.append(suggestions);
  }
  return [q.id,input];
}

export function createApprovals({mount,grants,send,changed,error,now=()=>performance.now()}){
  const entries=new Map(), single=new Set();
  let review=null, allowed=[], settled=-Infinity;

  function next(){
    const rows=[...entries.values()], batch=rows[0]?.batch;
    if(!batch || single.has(batch))return rows.slice(0,1);
    return rows.filter(row=>row.batch===batch).slice(0,BATCH);
  }
  // Ignore a double click, or a press on a prompt that just changed under the pointer.
  const early=event=>!review || review.sending || event.detail>1 || now()<settled;

  function show(){
    const rows=next();
    if(!rows.length){
      review=null;mount.hidden=true;mount.replaceChildren();
      return;
    }
    if(review?.sending)return;
    const same=review && rows.length===review.rows.length && rows.every((row,i)=>row===review.rows[i]);
    if(!same && !mount.hidden)settled=now()+SETTLE;
    // Keep the form, and anything typed in it, while the same request leads.
    if(review?.rows[0]===rows[0])review.rows=rows;
    else review=build(rows);
    review.label();
    mount.hidden=false;
  }

  function build(rows){
    const [entry]=rows, question=entry.type==="questions";
    const title=question?"Fern needs your input":titles[entry.kind]||"Allow this request?";
    const form=el("form"), status=el("span","","queue"), actions=el("div","","actions");
    form.tabIndex=-1;form.setAttribute("aria-label",title);
    status.setAttribute("role","status");
    form.append(el("strong",title),status);
    for(const [tag,value] of [["pre",entry.command],["small",entry.path],["p",entry.reason]]){
      if(!value)continue;
      if(tag==="pre" && entry.kind==="command" && value.includes("\n")){
        form.append(el("small",value.split("\n").length+" lines · Review the entire command"));
      }
      form.append(el(tag,value));
    }
    const fields=(entry.questions||entry.fields||[]).map(q=>field(form,q,question));
    const button=(cls,act)=>{
      const node=el("button","",cls);
      node.type="button";
      node.onclick=event=>{if(!early(event))act();};
      actions.append(node);
      return node;
    };
    const no=button("",()=>decide("deny"));
    const each=button("",()=>{single.add(entry.batch);show();});
    each.textContent="Review one by one";
    if(entry.session){
      const covers=el("p","Allow for this chat: "+entry.session,"scope");
      covers.id="session-scope";form.append(covers);
      const chat=button("session",()=>decide("session"));
      chat.textContent="Allow for this chat";chat.setAttribute("aria-describedby",covers.id);
    }
    if(entry.note)form.append(el("p",entry.note,"scope"));
    // Enter in a field submits, so only the narrowest answer is a submit button.
    const yes=button("positive");
    yes.type="submit";
    yes.onclick=event=>{if(early(event))event.preventDefault();};
    form.onsubmit=event=>{event.preventDefault();if(!early(event))void decide("once");};
    form.append(actions);
    const inside=mount.contains(document.activeElement);
    mount.replaceChildren(form);
    mount.scrollTop=0;
    if(inside)form.focus({preventScroll:true});
    return {rows,fields,sending:false,label(){
      const count=this.rows.length, rest=entries.size-count;
      status.textContent=[count>1 && count+" identical requests",rest>0 && rest+" more waiting"].filter(Boolean).join(" · ");
      each.hidden=count<2;
      no.textContent=question?"Skip":(count>1?"Decline all "+count:"Decline")+(entry.stops?" and stop":"");
      yes.textContent=question?"Reply":count>1?"Allow all "+count+" once":entry.kind==="permissions"?"Allow for turn":"Allow once";
    }};
  }

  async function decide(choice){
    const current=review, held=allowed, {rows,fields}=current;
    const values=choice==="deny"?[]:fields.map(([id,input])=>[id,input.value]).filter(([,value])=>value);
    const answers=Object.fromEntries(values);
    let sent=0, failure=null;
    current.sending=true;
    try{
      for(const entry of rows){
        const {request}=entry;
        // Skip a withdrawn request. Another chat can reuse the number, never the entry.
        if(entries.get(request)!==entry)continue;
        await send(entry,entry.type==="questions"?{type:"respond",request,answers}
          :{type:"decide",request,allow:choice!=="deny",choice,answers});
        sent++;
        if(entries.get(request)===entry)entries.delete(request);
      }
    }catch(reason){failure=reason;}
    current.sending=false;
    // The turn can end first. The grant still lasts, unless its chat is gone too.
    if(choice==="session" && sent && held===allowed){allowed.push(rows[0]);list();}
    if(review!==current)return;
    show();changed();
    if(failure)error(failure);
  }

  // Codex drops these with its process, so the list ends with the chat too.
  function list(){
    if(!grants)return;
    const lines=allowed.map(entry=>{
      const line=el("div",entry.command||entry.reason);
      line.append(el("small",entry.session));
      return line;
    });
    grants.replaceChildren(...lines.length?lines:[el("p","You have not allowed anything for this whole chat.")]);
  }

  function clear(){entries.clear();single.clear();show();}
  function reset(){clear();allowed=[];list();}
  list();
  return {
    add(entry){entries.set(entry.request,entry);show();},
    remove(request){if(entries.delete(request))show();},
    clear,reset,
    get size(){return entries.size;}
  };
}
