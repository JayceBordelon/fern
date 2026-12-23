// One line on the start screen when Rosetta runs the Intel app on a Mac with Apple silicon.
const line=document.getElementById("translated");
const {invoke}=window.__TAURI__.core;
line.querySelector("button").onclick=()=>invoke("download_native").catch(reason=>{line.querySelector("span").textContent=reason;});
line.hidden=!await invoke("translated").catch(()=>false);
