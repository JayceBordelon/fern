// The setting that keeps the results of tasks. The daemon owns it, so Settings asks when it opens.
const {invoke}=window.__TAURI__.core;
const settings=document.getElementById("preferences"), box=document.getElementById("results"), line=document.getElementById("results-state");
const dialog=document.getElementById("forget-results");

async function ask(on){
  const before=on===undefined?box.checked:!on;
  box.disabled=true;
  try{box.checked=(await invoke("results",{on})).on;box.disabled=false;line.textContent="";}
  catch(reason){box.checked=before;box.disabled=on===undefined;line.textContent=String(reason);}
}
box.addEventListener("change",()=>{
  if(box.checked)return ask(true);
  // Nothing is deleted before the answer, so the switch stays on until then.
  box.checked=true;
  dialog.returnValue="";
  dialog.showModal();
});
dialog.addEventListener("close",()=>{if(dialog.returnValue==="forget")return ask(false);});
settings.addEventListener("toggle",()=>{if(settings.open)return ask();});
