// The messages that wait in the daemon. It owns the list and decides when one leaves.
const pauses={
  stopped:"Paused after you stopped the response",
  failed:"Paused after an error",
  ended:"Paused because the last turn did not finish",
  signed_out:"Paused because nobody is signed in"
};
// Claude takes a follow-up only between steps, which a long command can delay for minutes.
const moving={sending:"Sending…",steering:"Goes in after the current step"};
const holds={...pauses,...moving,
  unconfirmed:"Check the first follow-up to continue",
  approval:"Waiting for your answer above",
  busy:"Queued for the next reply",
  editing:"Waiting for your edit"
};
const notes={...moving,unconfirmed:"Delivery not confirmed. Check the session before sending it again."};

const el=(tag,value="",cls="")=>{
  const node=document.createElement(tag);
  node.textContent=value;
  node.className=cls;
  return node;
};
const set=(node,value)=>{if(node.textContent!==value)node.textContent=value;};

// WebKit sends the Enter that commits a composition after compositionend. It has
// isComposing false, so only the legacy key code tells it from a real Enter.
export const composing=event=>event.isComposing||event.keyCode===229;

function preview(text){
  const line=text.trim().slice(0,600).replace(/\s+/g," ");
  return line.length<=240?line:line.slice(0,240).replace(/[\ud800-\udbff]$/,"")+"…";
}

// `request` sends an op with the message's id and rejects with the reason. `unsaved` gets the text of
// an editor whose message left without it.
export function createFollowups({mount,request,error,removed=()=>{},unsaved=()=>{}}){
  const rows=new Map(), drafts=new Map();
  let items=[], hold=null;

  const title=el("strong"), status=el("span"), resume=el("button","Resume"), list=el("ol");
  const heading=el("div","","followups-head");
  status.setAttribute("role","status");
  list.setAttribute("role","list");
  resume.type="button";
  resume.onclick=()=>{void ask({op:"resume"});focusRow(0);};
  heading.append(title,status,resume);
  mount.classList.add("followups");
  mount.setAttribute("role","region");
  mount.setAttribute("aria-label","Follow-ups");
  mount.hidden=true;
  mount.append(heading,list);

  async function ask(body){
    try{await request(body);return true;}
    catch(reason){error(reason);return false;}
  }
  // Keep the keyboard in the list, and return it to the composer when the list is empty.
  function focusRow(index){
    const item=items[Math.min(index,items.length-1)], row=rows.get(item?.id);
    const target=!row?document.getElementById("message"):drafts.has(item.id)?row.field:row.node;
    target?.focus({preventScroll:true});
  }
  function build(id){
    const node=el("li"), entry=el("div","","entry"), body=el("p"), note=el("small");
    const field=el("textarea"), actions=el("div","","actions");
    let busy=false;
    const action=(label,click)=>{
      const button=el("button",label);
      button.type="button";
      button.onclick=async()=>{
        const index=items.findIndex(item=>item.id===id);
        // A click can land after the message has left.
        if(index<0||busy)return;
        busy=true;
        const done=await click(items[index]);
        busy=false;paint();
        if(done!==false)focusRow(index);
      };
      actions.append(button);
      return button;
    };
    const again=action("Send again",()=>ask({op:"again",id}));
    // The daemon holds the message back while it is edited.
    const edit=action("Edit",async item=>await ask({op:"edit",id})&&!!drafts.set(id,{text:item.text,from:item.text}));
    const keep=action("Save",async()=>{
      const {text}=drafts.get(id);
      if(!text.trim())return false;
      if(text.startsWith("!")){error("A follow-up is a message. Type a command in the message field below.");return false;}
      field.readOnly=true;
      try{return await ask({op:"edit",id,text})&&drafts.delete(id);}
      finally{field.readOnly=false;}
    });
    const cancel=action("Cancel",()=>{drafts.delete(id);return ask({op:"edit",id,cancel:true});});
    const remove=action("Remove",async()=>{
      if(!await ask({op:"remove",id}))return false;
      items=items.filter(item=>item.id!==id);removed(id);
    });
    node.tabIndex=-1;
    field.rows=3;field.maxLength=131072;field.hidden=true;
    field.oninput=()=>{drafts.get(id).text=field.value;keep.disabled=!field.value.trim();};
    field.onkeydown=event=>{
      // Escape stops the turn anywhere else in the window.
      if(composing(event)||event.key==="Escape")event.stopPropagation();
      if(composing(event))return;
      if(event.key==="Escape"){event.preventDefault();cancel.onclick();}
      if(event.key==="Enter"&&!event.shiftKey){
        event.preventDefault();
        if(!event.repeat)keep.onclick();
      }
    };
    entry.append(body,note);node.append(entry,field,actions);list.append(node);
    return {node,entry,body,note,field,again,edit,keep,cancel,remove};
  }
  function draw(row,{id,text,images,status,command},index){
    const editing=drafts.has(id), resting=!editing && !Object.hasOwn(moving,status);
    row.node.dataset.status=status;
    row.entry.hidden=editing;
    set(row.body,[command?"Result of "+preview(text.slice(1)):preview(text),images && images+(images===1?" image":" images")].filter(Boolean).join(" · "));
    set(row.note,notes[status]??"");
    row.note.hidden=!row.note.textContent;
    // Leave the value of an open editor alone. Setting it would break a composition.
    if(editing && row.field.hidden)row.field.value=drafts.get(id).text;
    row.field.hidden=!editing;
    row.again.hidden=!resting||status!=="unconfirmed";
    row.remove.hidden=!resting;
    row.edit.hidden=!resting||!!command;
    row.keep.hidden=row.cancel.hidden=!editing;
    row.keep.disabled=!drafts.get(id)?.text.trim();
    const place=" follow-up "+(index+1);
    row.field.setAttribute("aria-label","Edit"+place);
    for(const button of [row.again,row.edit,row.keep,row.cancel,row.remove])
      button.setAttribute("aria-label",button.textContent+place);
  }
  function paint(){
    const count=items.length;
    let adrift=false;
    for(const [id,{node}] of rows)if(!items.some(item=>item.id===id)){
      adrift||=node.contains(document.activeElement);
      node.remove();rows.delete(id);
    }
    for(const [id,{text,from}] of drafts)if(!items.some(item=>item.id===id)){
      drafts.delete(id);
      if(text.trim()&&text!==from)unsaved(text);
    }
    items.forEach((item,index)=>{
      if(!rows.has(item.id))rows.set(item.id,build(item.id));
      draw(rows.get(item.id),item,index);
    });
    mount.hidden=!count;
    mount.dataset.hold=hold??"";
    set(title,count+(count===1?" follow-up":" follow-ups"));
    set(status,holds[hold]??"");
    resume.hidden=!Object.hasOwn(pauses,hold);
    if(adrift)focusRow(0);
  }

  return {
    show(next){
      ({items,hold}=next);
      // A new connection does not know what is being edited.
      for(const item of items)if(drafts.has(item.id)&&!rows.has(item.id))void ask({op:"edit",id:item.id});
      paint();
    },
    // The next list can bring the same messages back, with what was being edited.
    clear(keep){
      const open=keep?new Map(drafts):[];
      drafts.clear();items=[];hold=null;paint();
      for(const [id,draft] of open)drafts.set(id,draft);
    },
    get size(){return items.length;}
  };
}
