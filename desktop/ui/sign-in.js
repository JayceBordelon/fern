// Signing in with Google, in the place of the composer until somebody has. The daemon enforces it.
const $=id=>document.getElementById(id);
const invoke=(...args)=>window.__TAURI__.core.invoke(...args);

export function initSignIn(changed) {
  const panel=$("sign-in"), status=panel.querySelector("[role=status]"), go=$("sign-in-go"), cancel=$("sign-in-cancel");
  let needed=false, waiting=false;
  const say=text=>{status.textContent=text;};
  function show(){
    const focused=panel.contains(document.activeElement);
    panel.hidden=!needed;
    panel.setAttribute("aria-busy",String(waiting));
    go.hidden=waiting;
    cancel.hidden=!waiting;
    if(focused&&needed)(waiting?cancel:go).focus();
  }
  async function check(){
    if(waiting)return;
    const was=needed;
    needed=await invoke("signed_in").then(yes=>yes===false,()=>was);
    if(waiting||was===needed)return;
    go.textContent="Continue with Google";
    say("");show();changed();
  }
  go.onclick=async()=>{
    if(waiting)return;
    waiting=true;
    say("Continue in your browser.");show();
    try{await invoke("sign_in");needed=false;}
    catch(reason){
      say(String(reason?.message??reason));
      go.textContent="Try again";
    }
    waiting=false;
    show();
    if(!needed)changed();
  };
  cancel.onclick=()=>void invoke("sign_in_cancel").catch(()=>{});
  panel.querySelector("[data-page]").onclick=({target})=>void invoke("open_page",{page:target.dataset.page})
    .catch(()=>say("Your browser did not open. Go to fern-agent.com/"+target.dataset.page+"."));
  // Signing out in a terminal, or a session that the server ended, shows as soon as somebody looks.
  addEventListener("focus",()=>void check());
  return {check,needed:()=>needed,focus:()=>(waiting?cancel:go).focus()};
}
