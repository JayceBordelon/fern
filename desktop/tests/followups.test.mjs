import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {test} from "node:test";
import {setImmediate as settle} from "node:timers/promises";
import {composing,createFollowups} from "../ui/followups.js";

function element(localName){
  const node={localName,children:[],dataset:{},hidden:false,disabled:false,value:"",
    classList:{add(name){node.className=name;}},
    append(...items){for(const item of items){item.parent=node;node.children.push(item);}},
    remove(){node.parent.children=node.parent.children.filter(child=>child!==node);node.parent=null;},
    contains(other){
      for(let at=other;at;at=at.parent)if(at===node)return true;
      return false;
    },
    setAttribute(name,value){node[name]=value;},
    focus(){document.activeElement=node;},
    set textContent(text){node.children=text?[{textContent:text}]:[];},
    get textContent(){return node.children.map(child=>child.textContent).join("");}
  };
  return node;
}
function memory(value=null){
  const store={value,writes:[],getItem:()=>store.value,setItem(name,next){
    assert.equal(name,"fern.followups.v1");
    store.value=next;store.writes.push(next);
  }};
  return store;
}

// Plays chat.js. It makes the same reports in the same order, and the provider answers on request.
function setup(storage=memory()){
  Object.defineProperty(globalThis,"localStorage",{configurable:true,value:storage});
  const message=element("textarea"), mount=element("div");
  globalThis.document={activeElement:message,createElement:element,getElementById:id=>id==="message"?message:null};
  const sent=[], steers=[], changes=[];
  const chat={key:0,run:null,thread:null,busy:false,approval:false,connected:false,canSteer:false,turn:""};
  let turns=0;
  const outbox=createFollowups({mount,changed:shown=>changes.push(shown),
    send(item,binding){
      sent.push({...item,...binding,busy:chat.busy});
      if(!chat.slow){chat.busy=true;render();}
      return chat.sending?.();
    },
    steer:(item,binding)=>new Promise((resolve,reject)=>steers.push({...item,...binding,resolve,reject}))
  });
  function render(){
    const {key,run,thread,...now}=chat;
    outbox.bind({key,run,thread});outbox.state(now);
  }
  const report=async change=>{Object.assign(chat,change);render();await settle();};
  const over={busy:false,approval:false,canSteer:false};
  const host={chat,report,
    async open(thread="a"){
      await report({...over,key:chat.key+1,thread,run:"run-"+thread,busy:true,connected:false});
      await report({busy:false,connected:true});
    },
    async accept(turn="turn-"+(++turns)){
      chat.turn=turn;outbox.delivered(turn);
      await report({canSteer:true});
    },
    async compose(){await report({busy:true});await host.accept();},
    async finish(status="completed"){
      if(status==="completed")outbox.completed();
      if(status==="failed")outbox.failed("Turn failed.");
      await report(over);
    },
    async close(){outbox.failed("Codex disconnected.");await report({...over,connected:false});},
    async stop(){outbox.pause();await report({canSteer:false});}
  };
  const [heading,list]=mount.children;
  const row=index=>{
    const node=list.children[index], [entry,field,actions]=node.children;
    return {node,field,text:entry.children[0].textContent,note:entry.children[1].textContent,
      buttons:actions.children.filter(button=>!button.hidden&&!button.disabled)};
  };
  const labels=index=>row(index).buttons.map(button=>button.textContent);
  function find(label,index=0){
    const button=[...row(index).buttons,heading.children[2]].find(node=>!node.hidden&&node.textContent===label);
    assert.ok(button,label+" should be offered on row "+(index+1));
    return button;
  }
  const press=async(label,index)=>{find(label,index).onclick();await settle();};
  const type=(index,value)=>{const {field}=row(index);field.value=value;field.oninput();return field;};
  return {outbox,host,chat,mount,message,storage,sent,steers,changes,row,labels,find,press,type,
    list:()=>list.children.map((_,index)=>row(index).text),
    left:()=>sent.map(item=>item.text),
    status:()=>heading.children[1].textContent,
    resumable:()=>!heading.children[2].hidden};
}
// A chat with one composer message running and the given follow-ups behind it.
async function during(texts,storage){
  const ui=setup(storage);
  await ui.host.open();await ui.host.compose();
  for(const text of texts)assert.ok(ui.outbox.enqueue(text));
  await settle();
  return ui;
}
function key(field,options){
  const event={key:"Enter",keyCode:13,isComposing:false,shiftKey:false,repeat:false,...options,
    preventDefault(){this.prevented=true;},stopPropagation(){this.stopped=true;}};
  field.onkeydown(event);
  return event;
}

test("Follow-ups leave in order, one per finished turn, even when their text repeats",async()=>{
  const {outbox,host,mount,sent,left,list,status}=await during(["continue","continue","then test"]);
  assert.equal(outbox.enqueue(" \n "),null);
  assert.deepEqual(left(),[]);assert.match(status(),/after this turn/);
  await host.finish();assert.deepEqual(left(),["continue"]);
  await host.accept();assert.deepEqual(list(),["continue","then test"]);
  assert.equal(sent.length,1);
  await host.finish();await host.accept();await host.finish();
  assert.deepEqual(left(),["continue","continue","then test"]);
  assert.equal(new Set(sent.map(item=>item.id)).size,3);
  assert.ok(sent.every(item=>item.key===1 && item.thread==="a" && item.run==="run-a"));
  await host.accept();await host.finish();
  assert.ok(mount.hidden);assert.equal(sent.length,3);
});

test("Only a new turn ID takes a message off the list, whatever else is repeated",async()=>{
  const {outbox,host,chat,sent,list,labels,row,status}=await during(["one","two"]);
  await host.finish();
  const old=chat.turn;
  outbox.delivered();outbox.delivered(old);outbox.completed();outbox.completed();
  await settle();
  assert.deepEqual(list(),["one","two"]);
  assert.deepEqual([status(),row(0).note],["Sending…","Sending…"]);
  assert.deepEqual(labels(0),[]);assert.deepEqual(labels(1),["Edit","Remove"]);
  await host.accept();
  assert.deepEqual(list(),["two"]);
  outbox.delivered(chat.turn);await settle();
  assert.deepEqual(list(),["two"]);
  // The early completed() was about another turn, so it cannot vouch for this one.
  await host.finish("interrupted");
  assert.equal(sent.length,1);assert.match(status(),/did not finish/);
});

test("The chat can report an outcome before or after it goes idle, but not leave it out",async()=>{
  for(const report of [
    ui=>{ui.outbox.completed();ui.outbox.state({busy:false});},
    ui=>{ui.outbox.state({busy:false});ui.outbox.completed();}
  ]){
    const ui=await during(["next"]);
    report(ui);await settle();
    assert.deepEqual(ui.left(),["next"]);
  }
  for(const outcome of [()=>{},outbox=>outbox.completed()]){
    const ui=await during(["next"]);
    // One event can pass through idle on its way into another turn.
    outcome(ui.outbox);ui.outbox.state({busy:false});ui.outbox.state({busy:true});await settle();
    assert.deepEqual(ui.left(),[]);
    ui.outbox.state({busy:false});await settle();
    assert.deepEqual(ui.left(),[]);assert.match(ui.status(),/did not finish/);
  }
});

test("A chat that is slow to report busy still gets one follow-up at a time",async()=>{
  const {outbox,host,chat,left}=await during(["one","two"]);
  chat.slow=true;
  await host.finish();
  outbox.delivered("named");await settle();
  assert.deepEqual(left(),["one"]);
  outbox.completed();await settle();
  assert.deepEqual(left(),["one","two"]);
});

test("An approval or a lost connection holds the list, and an answer never comes from it",async()=>{
  const {outbox,host,left,labels,status}=await during(["yes"]);
  await host.report({approval:true});
  assert.match(status(),/your answer above/);
  assert.deepEqual(labels(0),["Edit","Remove"]);
  outbox.completed();await host.report({busy:false});
  assert.deepEqual(left(),[]);
  await host.report({connected:false,approval:false});
  assert.match(status(),/to connect/);assert.deepEqual(left(),[]);
  await host.report({connected:true});
  assert.deepEqual(left(),["yes"]);
});

test("Stop pauses what was waiting, however the turn ends",async()=>{
  for(const end of ["interrupted","completed"]){
    const {outbox,host,left,press,status,resumable}=await during(["one","two"]);
    assert.ok(!resumable());
    await host.stop();
    outbox.enqueue("three");
    await host.finish(end);
    assert.deepEqual(left(),[]);assert.match(status(),/pressed Stop/);assert.ok(resumable());
    // A message from the composer is the person's own choice. It does not release the rest.
    await host.compose();await host.finish();
    assert.deepEqual(left(),[]);
    await press("Resume");
    for(let i=0;i<3;i++){await host.accept();await host.finish();}
    assert.deepEqual(left(),["one","two","three"]);
  }
});

test("A message written after Stop goes out once the stopped turn is over",async()=>{
  const {outbox,host,left}=await during([]);
  await host.stop();
  outbox.enqueue("do this instead");await settle();
  assert.deepEqual(left(),[]);
  await host.finish("interrupted");
  assert.deepEqual(left(),["do this instead"]);
});

test("A pause ends with the list it applied to",async()=>{
  const {outbox,host,left,press}=await during(["one"]);
  await host.stop();await press("Remove");
  outbox.enqueue("two");
  await host.finish("interrupted");
  assert.deepEqual(left(),["two"]);
});

test("Stop during a send waits for proof, then leaves the rest paused",async()=>{
  const {host,left,list,status,press}=await during(["one","two"]);
  await host.finish();await host.stop();
  assert.deepEqual(list(),["one","two"]);
  await host.accept();await host.finish("interrupted");
  assert.deepEqual(list(),["two"]);assert.match(status(),/pressed Stop/);
  await press("Resume");await host.stop();await host.finish("interrupted");
  assert.deepEqual(left(),["one","two"]);assert.match(status(),/Check the first/);
});

test("A failed or unexplained end pauses instead of sending into it",async()=>{
  for(const [end,reason] of [["failed",/after an error/],["interrupted",/did not finish/]]){
    const {host,left,press,status}=await during(["next"]);
    await host.finish(end);
    assert.deepEqual(left(),[]);assert.match(status(),reason);
    await press("Resume");assert.deepEqual(left(),["next"]);
  }
});

test("An unproven send is never repeated without the person asking",async()=>{
  const attempts=[];
  const losses={
    failed:[ui=>ui.host.finish("failed"),"Turn failed."],
    closed:[ui=>ui.host.close(),"Codex disconnected."],
    silent:[ui=>ui.host.finish("interrupted"),"Check the chat before sending it again."],
    rejected:[async()=>{attempts[0](Error("No session."));await settle();},"No session."]
  };
  for(const [name,[lose,why]] of Object.entries(losses)){
    const ui=await during(["one","two"]);
    const {host,chat,sent,left,row,labels,find,status,resumable}=ui;
    attempts.length=0;
    chat.sending=()=>new Promise((_,reject)=>attempts.push(reject));
    await host.finish();await lose(ui);
    assert.equal(row(0).note,"Delivery not confirmed. "+why,name);
    assert.equal(row(0).text,"one");
    assert.match(status(),/Check the first/);assert.ok(!resumable());
    await host.open();await host.compose();await host.finish();
    assert.deepEqual(left(),["one"],name);
    assert.deepEqual(labels(0),["Send again","Edit","Remove"]);
    const again=find("Send again");
    again.onclick();again.onclick();await settle();
    assert.deepEqual(left(),["one","one"],name);
    assert.equal(sent[1].id,sent[0].id);assert.equal(sent[1].key,2);
    // The first attempt can still fail out loud. That says nothing about the second.
    attempts[0](Error("late"));await settle();
    assert.equal(status(),"Sending…",name);
    await host.accept();await host.finish();
    assert.deepEqual(left(),["one","one","two"],name);
  }
});

test("Removing an unproven message leaves the rest paused, even if it is clicked again",async()=>{
  const {host,left,list,find,press,status}=await during(["one","two"]);
  await host.finish();await host.finish("failed");
  const again=find("Send again");
  await press("Remove");
  again.onclick();await settle();
  assert.deepEqual(list(),["two"]);assert.deepEqual(left(),["one"]);
  assert.match(status(),/after an error/);
});

test("A send that fails before it starts keeps the message and the reason",async()=>{
  for(const slow of [false,true]){
    const {host,chat,row,left,list,press}=await during(["one"]);
    chat.slow=slow;chat.sending=()=>{throw Error("Wrong chat.");};
    await host.finish();
    assert.deepEqual(list(),["one"]);assert.match(row(0).note,/not confirmed.*Wrong chat/);
    await host.finish("interrupted");
    chat.sending=null;await press("Send again");
    assert.deepEqual(left(),["one","one"]);assert.equal(row(0).note,"Sending…");
  }
});

test("A reconnect keeps the order and uses the new connection",async()=>{
  const {outbox,host,chat,sent,left,press,list,status}=await during(["one","two"]);
  // Only the connection key changes. Nobody reported a failure.
  await host.report({key:7,busy:true,connected:false});
  assert.deepEqual(list(),["one","two"]);
  await host.report({busy:false,connected:true});
  assert.deepEqual(left(),[]);assert.match(status(),/did not finish/);
  await press("Resume");
  assert.deepEqual([sent[0].text,sent[0].key],["one",7]);
  await host.accept("1");
  assert.deepEqual(list(),["two"]);
  await host.finish();await host.report({key:8,busy:false});
  assert.match(status(),/Check the first/);
  // A restarted client can count its turns from the beginning again.
  await press("Send again");await host.accept("1");
  assert.deepEqual(list(),[]);assert.deepEqual(left(),["one","two","two"]);
  // What was true of the old connection says nothing about the next one.
  await host.finish();
  outbox.bind({key:9,run:"run-b",thread:"b"});
  assert.ok(outbox.enqueue("other"));await settle();
  assert.equal(left().length,3);
});

test("Resuming a disconnected chat asks for it to be opened again, then sends",async()=>{
  const {host,changes,left,press}=await during(["one"]);
  await host.close();
  assert.deepEqual(changes.at(-1),{count:1,hold:"failed"});
  await press("Resume");
  assert.deepEqual(changes.at(-1),{count:1,hold:"offline"});
  await host.open();
  assert.deepEqual(left(),["one"]);
});

test("Follow-ups stay with their own chat and come back paused",async()=>{
  const {outbox,host,chat,mount,sent,left,list,row,press,status}=await during(["one","two"]);
  let reject;
  chat.sending=()=>new Promise((_,no)=>{reject=no;});
  await host.finish();
  await host.open("b");
  assert.ok(mount.hidden);assert.deepEqual(left(),["one"]);
  await host.compose();outbox.enqueue("other");
  reject(Error("late"));await settle();
  assert.match(status(),/after this turn/);
  await host.finish();
  assert.deepEqual([sent[1].text,sent[1].thread,sent[1].key],["other","b",2]);
  await host.accept();await host.finish();
  await host.open("a");
  assert.deepEqual(list(),["one","two"]);assert.match(row(0).note,/not confirmed/);
  await press("Remove");
  assert.match(status(),/left this chat/);assert.equal(sent.length,2);
  await press("Resume");
  assert.deepEqual([sent[2].text,sent[2].thread,sent[2].key],["two","a",3]);
});

test("A chat keeps its list as its IDs arrive, but never adopts another thread",async()=>{
  const {outbox,host,mount,left,list,press}=setup();
  assert.equal(outbox.enqueue("too early"),null);
  await host.report({key:1,busy:true});
  assert.ok(outbox.enqueue("next"));
  // Stop while connecting, then try again. Neither attempt has an ID yet.
  await host.stop();await host.report({key:2,busy:false});
  assert.deepEqual(list(),["next"]);
  await host.report({key:3,busy:true});
  await host.report({connected:true,run:"run-a"});await host.accept();
  await host.report({thread:"a"});
  assert.deepEqual(list(),["next"]);
  await host.report({thread:"b"});
  assert.ok(mount.hidden);assert.deepEqual(left(),[]);
  await host.finish();await host.report({key:4,thread:"a",run:null});
  assert.deepEqual(list(),["next"]);
  await press("Resume");assert.deepEqual(left(),["next"]);
  outbox.bind(null);await settle();
  assert.ok(mount.hidden);assert.equal(outbox.enqueue("nowhere"),null);
});

test("Steering is explicit, names the running turn and needs its answer",async()=>{
  const {outbox,host,chat,sent,steers,row,labels,list,press,find}=await during(["one","two","three"]);
  await host.report({canSteer:false});
  assert.deepEqual(labels(0),["Edit","Remove"]);
  await host.report({canSteer:true});
  assert.deepEqual(labels(1),["Steer now","Edit","Remove"]);assert.equal(steers.length,0);
  const now=find("Steer now",1);
  now.onclick();now.onclick();await settle();
  assert.equal(steers.length,1);
  const [{text,turn,key:session,thread}]=steers;
  assert.deepEqual([text,turn,session,thread],["two",chat.turn,1,"a"]);
  assert.match(row(1).note,/Sending to the current turn/);
  // One at a time, so a second one cannot overtake it.
  assert.deepEqual(labels(1),[]);assert.deepEqual(labels(0),["Edit","Remove"]);
  steers[0].resolve(chat.turn);await settle();
  assert.deepEqual(list(),["one","three"]);
  await press("Steer now",1);steers[1].resolve();await settle();
  assert.match(row(1).note,/not confirmed/);
  await press("Steer now",0);steers[2].reject(Error("refused"));await settle();
  assert.match(row(0).note,/still queued/);
  assert.equal(sent.length,0);
  await host.finish();
  assert.deepEqual(sent.map(item=>item.text),["one"]);
  assert.equal(outbox.steer(" "),null);
});

test("Steering waits for a named turn and ignores a click that comes after it",async()=>{
  const {outbox,host,steers,labels,find}=setup();
  await host.open();
  await host.report({busy:true,canSteer:true});
  outbox.enqueue("one");await settle();
  assert.deepEqual(labels(0),["Edit","Remove"]);
  await host.accept();
  const now=find("Steer now");
  await host.finish("failed");
  now.onclick();await settle();
  assert.equal(steers.length,0);
});

test("Steering from the composer queues when the turn cannot take it",async()=>{
  const {outbox,host,chat,steers,left,list,row,press}=await during(["one"]);
  await host.report({canSteer:false});
  assert.ok(outbox.steer("unsupported"));await settle();
  assert.equal(steers.length,0);assert.match(row(1).note,/still queued/);
  await press("Remove",1);await host.report({canSteer:true});
  assert.ok(outbox.steer("now"));await settle();
  assert.equal(steers[0].text,"now");
  steers[0].resolve(chat.turn);await settle();
  await host.report({approval:true});
  assert.ok(outbox.steer("during a question"));await settle();
  assert.equal(steers.length,1);
  assert.deepEqual(list(),["one","during a question"]);assert.match(row(1).note,/still queued/);
  await host.report({approval:false});
  outbox.pause();
  assert.ok(outbox.steer("too late"));
  await host.stop();
  assert.equal(steers.length,1);
  await host.finish("interrupted");
  assert.deepEqual(left(),[]);
});

test("A turn that ends before a steer is answered neither repeats nor loses it",async()=>{
  // Refused late: it goes out next, once.
  let ui=await during(["one","two"]);
  await ui.press("Steer now");await ui.host.finish();
  assert.deepEqual(ui.left(),[]);assert.match(ui.row(0).note,/not confirmed/);
  ui.steers[0].reject(Error("No active turn."));await settle();
  assert.deepEqual(ui.left(),["one"]);
  await ui.host.accept();await ui.host.finish();
  assert.deepEqual(ui.left(),["one","two"]);
  // Taken late: it never goes out again.
  ui=await during(["one","two"]);
  await ui.press("Steer now");const turn=ui.chat.turn;await ui.host.finish();
  ui.steers[0].resolve(turn);await settle();
  assert.deepEqual(ui.left(),["two"]);
  // Answered after a disconnect: a refusal no longer proves anything.
  for(const reopened of [false,true]){
    ui=await during(["one"]);
    await ui.press("Steer now");await ui.host.close();
    if(reopened)await ui.host.open();
    ui.steers[0].reject(Error("Codex disconnected."));await settle();
    if(!reopened)await ui.host.open();
    assert.match(ui.row(0).note,/not confirmed/);assert.deepEqual(ui.left(),[]);
  }
});

test("Proof that arrives before a repeat has left cancels the repeat",async()=>{
  for(const [proof,expected] of [["turn-1",[]],["",["one"]]]){
    const {host,steers,left,list,press}=await during(["one"]);
    await press("Steer now");await host.finish();
    await host.compose();await press("Send again");
    steers[0].resolve(proof);await settle();
    assert.deepEqual(list(),expected);
    await host.finish();
    assert.deepEqual(left(),expected);
  }
});

test("A late steer answer cannot undo what the person decided, or touch another chat",async()=>{
  for(const [label,answer,expected] of [["Remove","reject",[]],["Send again","resolve",["one"]],["Edit","resolve",[]]]){
    const {host,chat,steers,left,list,press}=await during(["one"]);
    await press("Steer now");await host.finish();await press(label);
    steers[0][answer](chat.turn);await settle();
    assert.deepEqual(left(),expected,label);
    assert.deepEqual(list(),label==="Remove"?[]:["one"],label);
  }
  for(const [answer,kept] of [["resolve",[]],["reject",["one"]]]){
    const {outbox,host,storage,steers,left,list,press}=await during(["one"]);
    await press("Steer now");
    await host.open("b");await host.compose();outbox.enqueue("other");
    steers[0][answer]("turn-1");await settle();
    assert.deepEqual(list(),["other"]);
    assert.equal(JSON.parse(storage.value).some(saved=>saved.thread==="a"),kept.length>0);
    await host.open("a");
    assert.deepEqual(list(),kept);assert.deepEqual(left(),[]);
  }
});

test("Edits and removals win or lose cleanly against the turn ending",async()=>{
  const {host,left,labels,find,press,type,row,status}=await during(["draft","two","three"]);
  await press("Edit");
  assert.equal(row(0).field.value,"draft");assert.deepEqual(labels(0),["Save","Cancel"]);
  await host.finish();
  assert.deepEqual(left(),[]);assert.match(status(),/your edit/);
  key(type(0," "));await settle();
  assert.deepEqual(labels(0),["Cancel"]);assert.deepEqual(left(),[]);
  type(0,"final");
  const edit=row(0).node.children[2].children.find(button=>button.textContent==="Edit");
  await press("Save");
  assert.deepEqual(left(),["final"]);
  // A click that was already on its way finds the message gone.
  edit.onclick();await settle();
  assert.ok(row(0).field.hidden);
  await host.accept();
  await press("Edit",1);await press("Remove",0);
  await host.finish();assert.deepEqual(left(),["final"]);
  type(0,"unwanted");
  const cancel=find("Cancel");
  cancel.onclick();cancel.onclick();await settle();
  assert.deepEqual(left(),["final","three"]);
});

test("Choosing a candidate never saves, cancels or reaches the Stop shortcut",async()=>{
  assert.ok(composing({isComposing:true,keyCode:13}) && composing({isComposing:false,keyCode:229}));
  assert.ok(!composing({isComposing:false,keyCode:13}));
  const {host,left,press,type,row,list}=await during(["one","two"]);
  await press("Edit",1);
  const field=type(1,"にほ");
  for(const options of [{isComposing:true},{keyCode:229},{key:"Escape",isComposing:true},{key:"Escape",keyCode:229}]){
    const event=key(field,options);
    assert.ok(event.stopped && !event.prevented);
    assert.ok(!field.hidden);
  }
  // The list repaints around an open composition without touching its node or value.
  field.value="にほん";
  await host.finish();await host.accept();
  assert.deepEqual(left(),["one"]);
  assert.equal(row(0).field,field);assert.equal(field.value,"にほん");
  field.oninput();
  assert.ok(!key(field,{shiftKey:true}).prevented);
  assert.ok(key(field,{repeat:true}).prevented);assert.ok(!field.hidden);
  key(field);await settle();
  assert.deepEqual(list(),["にほん"]);assert.ok(field.hidden);
  await press("Edit");type(0,"gone");
  const escape=key(field,{key:"Escape",keyCode:27});
  assert.ok(escape.prevented && escape.stopped);await settle();
  assert.deepEqual(list(),["にほん"]);
});

test("The keyboard stays in the list and returns to the composer when it empties",async()=>{
  const {host,message,row,press}=await during(["one","two"]);
  await press("Edit");assert.equal(document.activeElement,row(0).field);
  await press("Cancel");assert.equal(document.activeElement,row(0).node);
  const second=row(1).node;
  await press("Remove");assert.equal(document.activeElement,second);
  await host.finish();await host.accept();
  assert.equal(document.activeElement,message);
});

test("An open edit survives a visit to another chat",async()=>{
  const {host,press,type,row,labels}=await during(["one"]);
  await press("Edit");type(0,"half writ");
  await host.finish("failed");await host.open("b");await host.open("a");
  assert.equal(row(0).field.value,"half writ");assert.deepEqual(labels(0),["Save","Cancel"]);
});

test("A restart keeps times, lengths and order, and asks for the text again",async()=>{
  const storage=memory();
  let ui=await during(["PRIVATE one","PRIVATE second"],storage);
  await ui.press("Edit");ui.type(0,"PRIVATE edited");await ui.press("Save");
  await ui.press("Steer now",1);ui.steers[0].reject(Error("PRIVATE"));await settle();
  await ui.host.stop();
  ui=setup(storage);
  await ui.host.open("b");await ui.host.compose();await ui.host.open();
  assert.equal(ui.list().length,2);assert.match(ui.status(),/Write the first/);
  assert.match(ui.row(0).note,/^Queued .*\d.* · 14 characters\.$/);
  assert.deepEqual(ui.labels(0),["Write again","Remove"]);
  await ui.host.compose();ui.outbox.enqueue("PRIVATE new");await ui.host.finish();
  assert.deepEqual(ui.left(),[]);
  await ui.press("Write again");
  assert.equal(ui.row(0).field.value,"");assert.deepEqual(ui.labels(0),["Cancel"]);
  ui.type(0,"PRIVATE again");await ui.press("Save");
  assert.deepEqual(ui.left(),["PRIVATE again"]);
  await ui.host.accept();await ui.host.finish();
  assert.deepEqual(ui.left(),["PRIVATE again"]);
  await ui.press("Remove");
  assert.deepEqual(ui.left(),["PRIVATE again","PRIVATE new"]);
  await ui.host.accept();
  assert.equal(storage.value,"[]");
  assert.ok(storage.writes.length>5 && storage.writes.every(text=>!text.includes("PRIVATE")));
  assert.ok(ui.changes.every(shown=>Object.keys(shown).join()==="count,hold"));
});

test("Closing during a send leaves it in doubt, not queued",async()=>{
  const storage=memory();
  let ui=await during(["one"],storage), atSend;
  ui.chat.sending=()=>{atSend=storage.value;};
  await ui.host.finish();
  ui=setup(memory(atSend));
  await ui.host.open();
  assert.match(ui.row(0).note,/3 characters\. Delivery not confirmed\. Check the chat/);
  await ui.press("Write again");ui.type(0,"one");await ui.press("Save");
  assert.deepEqual(ui.left(),[]);
  await ui.press("Send again");
  assert.deepEqual(ui.left(),["one"]);
});

test("Stored lists are bounded, scoped to a chat and optional",async()=>{
  const row=(id,extra)=>({thread:id,run:null,items:[{id,at:1,chars:2,sent:false}],...extra});
  const crowded=memory(JSON.stringify(Array.from({length:40},(_,i)=>row("t"+i))));
  await during(["one"],crowded);
  const saved=JSON.parse(crowded.value);
  assert.equal(saved.length,32);assert.equal(saved[0].thread,"a");assert.equal(saved[0].items[0].chars,3);
  // A chat saved before its thread was known is still found by its run.
  const early=setup(memory(JSON.stringify([row(null,{run:"run-a",items:[{id:"x"},null,{}]}),row("a2")])));
  await early.host.open();
  assert.equal(early.list().length,1);assert.match(early.row(0).note,/not confirmed/);
  const blocked={getItem(){throw Error("denied");},setItem(){throw Error("full");}};
  for(const storage of [blocked,memory("{"),memory("7"),memory("[null,{}]")]){
    const ui=await during(["one"],storage);
    await ui.host.finish();
    assert.deepEqual(ui.left(),["one"]);
  }
});

test("Repeated reports do nothing, so the chat can report on every render",async()=>{
  const {outbox,host,chat,changes,mount,row,storage}=await during(["a  long\n line ".repeat(60)]);
  assert.equal(row(0).text.length,241);assert.ok(!row(0).text.includes("\n"));
  await host.report({canSteer:false});
  assert.deepEqual(changes,[{count:1,hold:"busy"}]);
  const writes=storage.writes.length, {node}=row(0);
  let paints=0;
  Object.defineProperty(mount,"hidden",{get:()=>false,set(){paints++;}});
  for(let i=0;i<50;i++){
    const {key,run,thread,...now}=chat;
    outbox.bind({key,run,thread});outbox.state(now);outbox.state({});
    await settle();
  }
  assert.deepEqual([paints,changes.length,storage.writes.length],[0,1,writes]);
  assert.equal(row(0).node,node);
});

test("Styles use only palette colors and states the outbox reports",()=>{
  const read=path=>readFileSync(new URL(path,import.meta.url),"utf8");
  const css=read("../ui/followups.css"), source=read("../ui/followups.js");
  const {tones,desktop}=JSON.parse(read("../../cli/assets/palette.json"));
  assert.doesNotMatch(css,/#[\da-f]{3,8}\s*[;,)}]|rgba?\(|hsla?\(/i);
  for(const [,name] of css.matchAll(/var\(--([\w-]+)/g))
    assert.ok(Object.hasOwn(tones,name)||Object.hasOwn(desktop.colors,name),name);
  for(const [,name] of css.matchAll(/data-(?:hold|status)=(\w+)/g))assert.match(source,new RegExp("\\b"+name+":\""));
});

function dice(seed){
  return sides=>{
    seed=seed+0x6d2b79f5|0;
    let mixed=Math.imul(seed^seed>>>15,1|seed);
    mixed=mixed+Math.imul(mixed^mixed>>>7,61|mixed)^mixed;
    return ((mixed^mixed>>>14)>>>0)%sides;
  };
}
// Each follow-up gets one pass to leave. Only the person or a refused steer grants another.
test("Random event orders never reorder, repeat, leak, lose or strand a follow-up",async()=>{
  let handed=0,steered=0;
  for(let seed=1;seed<=300;seed++){
    const roll=dice(seed), ui=setup(), {outbox,host,chat}=ui, where="seed "+seed;
    const books={a:[],b:[]};
    let asked=false,named=false,stopping=false,count=0;
    const open=()=>books[chat.thread].filter(entry=>!entry.gone);
    const fence=on=>{for(const entry of open())entry.fenced=on;};
    const over=()=>{asked=named=stopping=false;for(const entry of open())entry.out=false;};
    chat.sending=()=>{
      assert.ok(!asked && chat.connected && !chat.approval,where+" hold");
      asked=true;
    };
    function check(){
      for(const item of ui.sent.splice(0)){
        const [first]=open();
        assert.equal(item.id,first?.id,where+" order");
        assert.deepEqual([item.key,item.thread,item.busy],[chat.key,chat.thread,false],where+" chat");
        assert.ok(first.passes-->0,where+" repeat");
        assert.ok(!first.fenced,where+" pause");
        first.out=true;first.attempt=null;handed++;
      }
      assert.equal(ui.list().length,open().length,where+" lost");
    }
    async function click(label,index){
      const entry=open()[index];
      if(label==="Edit"||label==="Remove")entry.attempt=null;
      if(label==="Send again")entry.passes=1;
      if(label==="Send again"||label==="Resume")fence(false);
      if(label==="Remove")entry.gone=true;
      if(label==="Save")ui.type(index,"edited "+(++count));
      if(label==="Steer now"){
        assert.ok(named && !stopping && !chat.approval,where+" steer");
        entry.passes--;steered++;
      }
      await ui.press(label,index);
      if(label==="Steer now"){
        const steer=ui.steers.at(-1);
        assert.deepEqual([steer.id,steer.turn,steer.key],[entry.id,chat.turn,chat.key],where+" steer");
        entry.attempt=steer;steer.entry=entry;
      }
    }
    const steps={
      async write(){
        books[chat.thread].push({id:outbox.enqueue("message "+(++count)),passes:1});
        await settle();
      },
      async compose(){if(chat.connected && !chat.busy){asked=true;await host.report({busy:true});}},
      async name(){
        if(!asked||named)return;
        const entry=open().find(row=>row.out);
        if(entry)entry.gone=true;
        named=true;await host.accept();
        if(stopping)await host.report({canSteer:false});
      },
      async finish(){if(named){over();await host.finish();}},
      async fail(){if(asked){fence(true);over();await host.finish("failed");}},
      async vanish(){if(asked){if(!stopping)fence(true);over();await host.finish("interrupted");}},
      async stop(){if(asked && !stopping){fence(true);stopping=true;await host.stop();}},
      async ask(){if(named)await host.report({approval:!chat.approval});},
      async close(){if(chat.connected){fence(true);over();await host.close();}},
      async move(thread="ab"[roll(2)]){
        if(thread!==chat.thread||asked && !stopping)fence(true);
        over();await host.open(thread);
      },
      async click(){
        if(!open().length)return;
        const index=roll(open().length), labels=ui.labels(index);
        if(ui.resumable())labels.push("Resume");
        if(labels.length)await click(labels[roll(labels.length)],index);
      },
      async steer(){
        const ready=open().map((_,index)=>index).filter(index=>ui.labels(index).includes("Steer now"));
        if(ready.length)await click("Steer now",ready[roll(ready.length)]);
      },
      async answer(){
        const [steer]=ui.steers.splice(roll(ui.steers.length||1),1);
        if(!steer)return;
        const {entry}=steer, counts=entry.attempt===steer, kind=roll(3);
        if(kind===0){if(counts)entry.gone=true;steer.resolve(steer.turn);}
        if(kind===1){if(counts && steer.key===chat.key && chat.connected)entry.passes=1;steer.reject(Error("refused"));}
        if(kind===2)steer.resolve("");
        if(counts)entry.attempt=null;
        await settle();
      }
    };
    await host.open("a");
    const names=[...Object.keys(steps),"write","write","compose","name","name","click","steer","steer","answer"];
    for(let i=0;i<80;i++){await steps[names[roll(names.length)]]();check();}
    // With a person answering each question, every list empties.
    for(const thread of "ab"){
      await steps.move(thread);check();
      for(let turns=0;open().length;turns++){
        assert.ok(turns<400,where+" stuck: "+ui.status());
        const label=ui.resumable()?"Resume":["Send again","Cancel"].find(name=>ui.labels(0).includes(name));
        if(label)await click(label,0);
        else{assert.ok(asked,where+" idle: "+ui.status());await steps.name();await steps.finish();}
        check();
      }
      assert.ok(ui.mount.hidden);
    }
  }
  assert.ok(handed>1000 && steered>100,handed+" sends and "+steered+" steers");
});
