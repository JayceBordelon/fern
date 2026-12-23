// The first start after the update to one session. Chats lived in the browser storage before.
const old={chats:"fern.threads.v1",marks:"fern.lead.v1",followups:"fern.followups.v1"};
const routeKey="fern.defaultRoute.v1";
function read(key){
  try{return JSON.parse(localStorage.getItem(key));}catch{return null;}
}
const rows=key=>{
  const list=read(key);
  return Array.isArray(list)?list:[];
};
const numbers=list=>Array.isArray(list)?list.filter(Number.isSafeInteger):[];

// The newest chat becomes the session. Its old record goes only after the daemon has answered.
export async function adopt(request){
  const chat=rows(old.chats).find(row=>[row?.thread,row?.run,row?.workspace].every(value=>typeof value==="string"));
  if(chat){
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
  }
  for(const key of Object.values(old))localStorage.removeItem(key);
}
// An empty session starts with the model that new chats used, if the user picked it with this catalog.
export function adoptRoute(change){
  const saved=read(routeKey);
  localStorage.removeItem(routeKey);
  if(saved?.revised)change({model:saved.model,effort:saved.effort});
}
