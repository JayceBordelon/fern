// Settings > Personalization. The local daemon owns every rule about notes, which are files, and quotes.
// This panel shows all it keeps, asks before a conflict or a deletion, and adds nothing to a
// message on its own. The replies are described in cli/src/memory.rs.
const places={workspace:"This workspace",everywhere:"All workspaces"};
const day=at=>new Date(at).toLocaleDateString([],{dateStyle:"medium"});
const count=(n,word)=>n+" "+word+(n===1?"":"s");
const quoted=notes=>notes.map(text=>"“"+text+"”").join(", ");
const joined=parts=>parts.filter(Boolean).join(" · ");
const problem=reason=>String(reason?.message||reason);
// What a reset could not delete, because nobody knows what is in it.
const left=(files=[])=>!files.length?"":" "+(files.length===1?"1 file stays":files.length+" files stay")+", because Fern can’t use "+
  (files.length===1?"it":"them")+": "+files.slice(0,3).map(({file,reason})=>file+" ("+reason+")").join(", ")+
  (files.length>3?" and "+(files.length-3)+" more, listed below":"");

const el=(tag,text="",cls="")=>{
  const node=document.createElement(tag);
  node.textContent=text;
  if(cls)node.className=cls;
  return node;
};
const button=(label,click,cls)=>{
  const node=el("button",label,cls);
  node.type="button";node.onclick=()=>void click();
  return node;
};
const check=(label,hint)=>{
  const node=el("label","","memory-check"), input=el("input"), copy=el("span",label);
  input.type="checkbox";
  if(hint)copy.append(el("small",hint));
  node.append(input,copy);
  return {node,input};
};
const origin=({kind,author,at})=>(kind==="learned"?"From your corrections, confirmed ":"Saved by "+(author||"you")+" ")+day(at);
const only=stage=>stage!=="any"&&"Only in "+stage.replaceAll("_"," ");
function evidence(node,{for:said=[],against=[]}){
  if(!said.length&&!against.length)return;
  const box=el("details");
  box.append(el("summary",count(said.length+against.length,"quote")));
  for(const [title,quotes] of [["You said",said],["You also said",against]]){
    if(quotes.length)box.append(el("strong",title));
    for(const {quote,at} of quotes){
      const line=el("blockquote",quote);
      line.append(el("small",day(at)));box.append(line);
    }
  }
  node.append(box);
}

export function initMemory(root,request,folder){
  let view=null, editing=null, busy=false, serial=0;
  const status=el("p","","memory-status"), question=el("div","","memory-question");
  const panel=el("div"), lists=el("div");
  const recall=check("Recall notes","Fern shows the ones that fit as you write, and you check which to send. If it had none to show yet, the first message of a chat takes notes that fit along. Models can search them.");
  const saves=check("Let the Orchestrator save notes","It saves what later chats need. Each new note is named in the chat and listed here.");
  const learning=check("Learn from my corrections","Keeps up to 200 correction sentences per workspace. What you say on two days can become a suggestion. Turning this off stops collection. Use Reset to erase past corrections.");
  const form=el("form"), title=el("label"), name=el("span"), draft=el("textarea");
  const reach=el("label","Use it in"), scope=el("select"), always=check("Offer it even when no words match","Fern still picks at most three notes for a message.");
  const save=el("button","","positive"), cancel=button("Cancel",()=>fill()), bar=el("div","","actions");

  status.setAttribute("role","status");status.tabIndex=-1;
  question.setAttribute("role","group");question.setAttribute("aria-label","Your decision");
  question.tabIndex=-1;question.hidden=true;
  for(const [setting,{input}] of Object.entries({recall,saves,learning}))input.onchange=async()=>{
    if(!await act({op:"settings",[setting]:input.checked}))render();
  };
  draft.rows=2;draft.maxLength=900;draft.required=true;draft.placeholder="Use pnpm instead of npm.";
  for(const [value,label] of Object.entries(places)){
    const option=el("option",label);
    option.value=value;scope.append(option);
  }
  title.append(name,draft);reach.append(scope);bar.append(cancel,save);
  form.append(title,reach,always.node,bar);
  form.onsubmit=event=>{
    event.preventDefault();
    const body={op:"save",text:draft.value,scope:scope.value,always:always.input.checked};
    void settle({...body,...editing},fill);
  };
  panel.append(recall.node,saves.node,learning.node,form,lists);
  root.classList.add("memory");root.replaceChildren(status,question,panel);
  fill();render();

  function say(text,bad=false){
    status.textContent=text;status.dataset.bad=bad;
    // A long list can push this line out of view, which would hide why nothing happened.
    if(bad)status.scrollIntoView({block:"nearest"});
    // The button that was pressed is often gone by now.
    if(document.activeElement===document.body)status.focus({preventScroll:true});
  }
  function ask(text="",choices=[]){
    question.hidden=!text;
    question.replaceChildren();
    if(!text)return;
    const answers=el("div","","actions");
    answers.append(...choices.map(choice=>button(...choice)),button("Cancel",()=>ask()));
    question.append(el("p",text),answers);
    question.focus();
  }
  // Every change goes through here, one at a time. Refusals arrive as a sentence to show.
  async function act(body,done=""){
    if(busy)return null;
    busy=true;ask();
    try{
      const reply=await request(body)??{};
      if(reply.refused){say(reply.refused.message,true);return null;}
      if(!reply.conflicts && await load())say(reply.changed?"":done+left(reply.kept));
      return reply;
    }catch(reason){say(problem(reason),true);return null;}
    finally{busy=false;}
  }
  // Nothing is stored while notes disagree. Only the person can settle that.
  async function settle(body,done=()=>{}){
    const reply=await act(body,"Saved.");
    if(!reply)return;
    // Somebody changed the note since the edit began, in another window or in its file.
    if(reply.changed){
      const now=reply.changed;
      ask("This note has changed since you opened it. It now says "+quoted([now.text])+".",[
        ["Save mine",()=>settle({...body,version:now.version},done),"danger"],
        ["Edit the new text",()=>{fill(now);draft.focus();}]
      ]);
      return;
    }
    if(!reply.conflicts){done();return;}
    const rivals=reply.conflicts.map(note=>quoted([note.text])+" ("+places[note.scope]+")").join(", ");
    ask("You already have a note on this: "+rivals+". If you keep both, the narrower one wins, then the newer one.",[
      ["Replace it",()=>settle({...body,resolve:"replace"},done),"danger"],
      ["Keep both",()=>settle({...body,resolve:"keep"},done)]
    ]);
  }
  // Puts a note in the form, or empties it for a new one.
  function fill(note){
    editing=note?{id:note.id,version:note.version}:null;
    name.textContent=note?"Edit note":"Add a note";
    save.textContent=note?"Save changes":"Save note";
    cancel.hidden=!note;
    draft.value=note?.text??"";
    scope.value=note?.scope??"workspace";
    always.input.checked=!!note?.always;
    document.dispatchEvent(new Event("fern-sync"));
  }

  function row(item,summary,actions){
    const node=el("li"), buttons=el("div","","memory-actions");
    node.append(el("p",item.text),el("small",summary));
    if(item.conflicts?.length)
      node.append(el("small","Goes against "+quoted(item.conflicts.map(note=>note.text)),"memory-clash"));
    evidence(node,item);
    for(const [label,click,cls] of actions){
      const action=button(label,click,cls);
      action.setAttribute("aria-label",label+": "+item.text);
      buttons.append(action);
    }
    node.append(buttons);
    return node;
  }
  function noteRow(note){
    const {id,source,scope,stage,enabled,helpful}=note;
    const summary=joined([origin(source),source.edited&&"Edited "+day(source.edited),places[scope],only(stage),
      note.always&&"Any message",helpful!==null&&(helpful?"Rated helpful":"Rated not helpful"),!enabled&&"Paused"]);
    const node=row(note,summary,[
      ["Edit",()=>{fill(note);draft.focus();}],
      [enabled?"Pause":"Resume",()=>settle({op:"save",id,enabled:!enabled})],
      ...helpful===null?[]:[["Clear rating",()=>act({op:"feedback",id,kind:"none"})]],
      ["Delete",()=>ask("Delete "+quoted([note.text])+" and the quotes behind it?",[
        ["Delete",async()=>{if(await act({op:"forget",id},"Deleted.")&&editing?.id===id)fill();},"danger"]])]
    ]);
    node.dataset.paused=!enabled;
    return node;
  }
  function suggestionRow(item){
    const {id,ready,days,scope,stage}=item;
    const never=["Never suggest",()=>act({op:"reject",id},"Fern won’t suggest this again here.")];
    return row(item,joined(["Said on "+count(days,"day"),places[scope],only(stage)]),
      ready?[["Save as note",()=>settle({op:"confirm",id}),"positive"],never]:
        [["Forget",()=>act({op:"forget",id},"Deleted.")],never]);
  }
  function listed(rows){
    const node=el("ul");
    node.append(...rows);
    return node;
  }
  function render(){
    panel.hidden=!view;
    if(!view)return;
    const {items=[],suggestions=[],unreadable=[]}=view;
    recall.input.checked=!!view.recall;saves.input.checked=!!view.saves;learning.input.checked=!!view.learning;
    const ready=suggestions.filter(item=>item.ready), heard=suggestions.filter(item=>!item.ready);
    const parts=[];
    if(ready.length)parts.push(el("h3","Suggestions"),listed(ready.map(suggestionRow)));
    parts.push(el("h3","Notes"),items.length?listed(items.map(noteRow)):el("p","No notes yet."));
    if(unreadable.length)parts.push(el("h3","Files that are not used"),listed(unreadable.map(({file,reason})=>{
      const node=el("li");
      node.append(el("p",file),el("small",reason));
      return node;
    })));
    if(heard.length){
      const box=el("details");
      box.append(el("summary","Heard, but not suggested ("+heard.length+")"),listed(heard.map(suggestionRow)));
      parts.push(box);
    }
    const bar=el("div","","memory-actions");
    bar.append(button("Open the folder",()=>folder().catch(reason=>say(problem(reason),true))),button("Reset…",()=>ask("Clear correction history across workspaces and keep saved notes, or delete personalization for this workspace or everywhere?",[
      ["Corrections only",()=>act({op:"reset",scope:"corrections"},"Cleared correction history. Notes kept."),"danger"],
      ["This workspace",()=>act({op:"reset",scope:"workspace"},"Deleted for this workspace."),"danger"],
      ["Everything",()=>act({op:"reset",scope:"all"},"Deleted everything."),"danger"]
    ])));
    parts.push(el("p","Each note is a file that you can also edit yourself."),bar);
    lists.replaceChildren(...parts);
  }
  async function load(){
    const token=++serial;
    let data=null,reason;
    try{data=await request({op:"list"});}catch(error){reason=error;}
    if(token!==serial)return false;
    view=data;render();
    if(!data)say(problem(reason),true);
    return !!data;
  }
  // The workspace can change between visits, so never show its last notes while the new ones load.
  async function refresh(){
    view=null;ask();render();
    if(editing)fill();
    say("Loading…");
    if(await load())say("");
  }

  return {refresh};
}
