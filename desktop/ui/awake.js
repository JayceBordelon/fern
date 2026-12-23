// The setting that keeps the computer awake. The daemon owns it, so Settings asks while it is open.
const {invoke}=window.__TAURI__.core;
const settings=document.getElementById("preferences"), select=document.getElementById("awake"), line=document.getElementById("awake-state");
const [,open,closed]=select.options;
let timer, latest=0;

// An open picker and a screen reader notice every write, so only changes are written.
function set(node,key,value){if(node[key]!==value)node[key]=value;}
function show({mode,lid,state,note}){
  set(open,"label",lid?"While the lid is open":"On");
  set(closed,"hidden",!lid);
  if(select.value!==mode){select.value=mode;document.dispatchEvent(new Event("fern-sync"));}
  return [state,note,mode==="closed"&&"With the lid closed, keep it on a hard surface, not in a bag."].filter(Boolean).join("\n");
}
async function ask(mode){
  clearTimeout(timer);
  const mine=++latest;
  let answer, problem;
  try{answer=await invoke("awake",{mode});}catch(reason){problem=String(reason);}
  // A later question has a newer answer.
  if(mine!==latest)return;
  set(select,"disabled",!answer);
  set(line,"textContent",answer?show(answer):problem);
  if(settings.open)timer=setTimeout(ask,2000);
}
select.addEventListener("change",()=>ask(select.value));
settings.addEventListener("toggle",()=>{if(settings.open)void ask();});
