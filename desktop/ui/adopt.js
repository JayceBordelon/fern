// The first start after the update to one session. Chats lived in the browser storage before. Those
// records stay as they are, because the last version still needs them if the user goes back to it.
const old={chats:"fern.threads.v1",marks:"fern.lead.v1"};
const routeKey="fern.defaultRoute.v1";
// What this version has taken over, by the key it came from. Nothing is taken over twice.
const takenKey="fern.adopted.v1";
function read(key){
  try{return JSON.parse(localStorage.getItem(key));}catch{return null;}
}
const rows=key=>{
  const list=read(key);
  return Array.isArray(list)?list:[];
};
const numbers=list=>Array.isArray(list)?list.filter(Number.isSafeInteger):[];
const taken=(key,value)=>read(takenKey)?.[key]===value;
const take=(key,value)=>localStorage.setItem(takenKey,JSON.stringify({...read(takenKey),[key]:value}));

// The newest chat becomes the session. It counts as taken only after the daemon has answered.
export async function adopt(request){
  const chat=rows(old.chats).find(row=>[row?.thread,row?.run,row?.workspace].every(value=>typeof value==="string"));
  if(!chat||taken(old.chats,chat.run))return;
  const {run,thread,workspace,driver="codex",model,effort}=chat;
  const mark=rows(old.marks).find(row=>row?.run===run);
  try{
    await request({op:"adopt",run,thread,workspace,driver,model,effort,
      read:{seq:Number.isSafeInteger(mark?.seq)?mark.seq:null,gaps:numbers(mark?.gaps),answered:numbers(mark?.answered)}});
  }catch(reason){
    if(reason?.code==="offline")throw reason;
    // The next start tries again, unless the session has messages by then.
    return;
  }
  take(old.chats,run);
}
// An empty session starts with the model that new chats used, if the user picked it with this catalog.
export function adoptRoute(change){
  const saved=read(routeKey);
  if(!saved?.revised)return;
  const route=JSON.stringify([saved.model,saved.effort]);
  if(taken(routeKey,route))return;
  take(routeKey,route);
  change({model:saved.model,effort:saved.effort});
}
