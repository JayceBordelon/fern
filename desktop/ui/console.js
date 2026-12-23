import {colors} from "./palette.js";

const $ = id => document.getElementById(id);
const invoke = (...args) => window.__TAURI__.core.invoke(...args);
export const sync = () => document.dispatchEvent(new Event("fern-sync"));
export const follow = run => document.dispatchEvent(new CustomEvent("fern-follow",{detail:run}));
export function chatButtons(busy) {
  for (const id of ["recents","compose"]) {
    $(id).disabled = busy
    $(id).title = busy ? "Finish this reply first" : $(id).getAttribute("aria-label")
  }
}
export function setOptions(select, rows, preferred) {
  const choice = preferred || select.value;
  select.replaceChildren(...rows.map(({id,name,hint})=>{
    const option=new Option(name,id);
    if(hint)option.dataset.hint=hint;
    return option;
  }));
  if (rows.some(r=>r.id===choice)) select.value=choice;
  sync();
}
export function efforts(models,model,id,preferred) {
  const {efforts:levels=[],defaultEffort}=models.find(m=>m.id===model)||{};
  const names={low:"Low",medium:"Medium",high:"High",xhigh:"Extra high",max:"Max"};
  const selected=levels.includes(preferred)?preferred:defaultEffort;
  setOptions($(id),levels.map(id=>({id,name:names[id]||id,hint:id===defaultEffort?"Default":""})),selected);
}

async function setupDockIcon() {
  const group=$("dock-icon"), error=$("icon-error");
  const select=mode=>invoke("dock_icon",{mode});
  const report=reason=>{error.textContent=String(reason);};
  let saved=await select(null).catch(report);
  if(!saved)return;
  const show=()=>{group.querySelector('input[value="'+saved+'"]').checked=true;};
  show();
  group.hidden=false;
  group.onchange=async event=>{
    error.textContent="";
    group.disabled=true;
    try{saved=await select(event.target.value);}
    catch(reason){report(reason);show();}
    finally{group.disabled=false;}
  };
}

export async function setupConsole(info,chat) {
  void setupDockIcon();
  const dialog=$("preferences"), driver=$("chat-driver"), model=$("model"), mode=$("mode");
  const note=$("terminal-note"), screen=$("screen"), launch=$("launch");
  let workspace,client,serial=0,confirmed=false;
  const session=()=>["new","continue","resume"].includes(mode.value);

  function update() {
    $("routes").hidden=!session();
    $("agy-hint").hidden=driver.value!=="agy";
    const warning={stop:"This stops the daemon and all its workers across all runs.",logout:"This signs you out of Fern."}[mode.value];
    $("launch-warning").hidden=!warning;
    $("launch-warning").textContent=warning||"";
    $("sign-in-note").hidden=mode.value!=="login";
    $("run").className=warning?"danger":"positive";
    $("run").textContent=warning ? "Confirm · "+mode.selectedOptions[0].text : session() ?
      (driver.value==="agy" && mode.value==="resume"?"Open Agent View":"Open "+chat.driverName()) : mode.selectedOptions[0].text;
    confirmed=false;
    sync();
  }
  model.addEventListener("change",update);
  mode.onchange=update;
  $("agent-view").onclick=()=>{mode.value="resume";update();launch.requestSubmit();};
  dialog.addEventListener("click",({target})=>{
    const page=target.dataset?.page;
    if(!page)return;
    $("page-error").textContent="";
    void invoke("open_page",{page}).catch(()=>{
      $("page-error").textContent="Your browser did not open. Go to fern-agent.com/"+page+".";
    });
  });
  $("solo").value=info.solo?"yes":"no";
  $("solo").disabled=info.solo;
  $("settings").onclick=()=>{
    mode.value="new";update();
    dialog.showModal();
  };
  dialog.onclose=()=>{ $("advanced").open=false; $("message").focus({preventScroll:true}); };
  await window.__TAURI__.event.listen("console-event",({payload:m})=>{
    if (!client || m.key!==client.key) return;
    if(m.type==="output") client.term.write(Uint8Array.from(m.bytes));
    if(m.type==="exit"){
      client.done=true;
      note.textContent=m.code===0?"Session ended":"Session ended · "+(m.code??"disconnected");
    }
  });
  async function close(){
    if(!client)return;
    const current=client;
    client=null;
    current.observer.disconnect();
    current.term.dispose();
    screen.replaceChildren();
    await invoke("console_close",{key:current.key}).catch(chat.error);
    $("terminal").hidden=$("end-client").hidden=true;
    $("transcript").hidden=$("dock").hidden=false;
    chat.returned();
  }
  $("end-client").onclick=()=>{
    if(client?.done) void close();
    else {
      const confirm=$("confirm-close");
      confirm.returnValue="";
      confirm.onclose=()=>confirm.returnValue==="end"?close():client?.term.focus();
      confirm.showModal();
    }
  };
  launch.onsubmit=async event=>{
    event.preventDefault();
    if (client || confirmed)return;
    confirmed=true;
    $("run").disabled=true;
    try {
      workspace=chat.workspace()||await invoke("choose_workspace");
      if(!workspace)return;
      const [{Terminal},{FitAddon}]=await Promise.all([import("./vendor/xterm.mjs"),import("./vendor/fit.mjs")]);
      const key=++serial;
      const term=new Terminal({fontFamily:'"Geist Mono", Menlo, monospace',fontSize:13,lineHeight:1.23,
        cursorBlink:!matchMedia("(prefers-reduced-motion: reduce)").matches,scrollback:8000,
        allowProposedApi:false,theme:{background:colors.background,foreground:colors.title,cursor:colors.frond,
          selectionBackground:colors.glow,black:colors.background,white:colors.title,blue:colors.chicory,
          cyan:colors.sparkle,green:colors.frond,yellow:colors.cream,red:colors.ember,magenta:colors.foxglove}});
      const fit=new FitAddon();
      const observer=new ResizeObserver(()=>{if(screen.clientWidth)fit.fit();});
      client={key,term,observer,done:false};
      dialog.close();
      $("terminal").hidden=$("end-client").hidden=false;
      $("transcript").hidden=$("dock").hidden=true;
      chatButtons(true)
      $("subject").textContent=session()?model.selectedOptions[0].text:mode.selectedOptions[0].text;
      note.textContent="Starting…";
      term.loadAddon(fit);
      term.open(screen);
      fit.fit();
      const error=reason=>{if(client?.key===key && !client.done)note.textContent=String(reason);};
      let inputs=Promise.resolve();
      term.onData(data=>{
        if (client?.key===key && !client.done) inputs=inputs.then(()=>invoke("console_input",{key,data})).catch(error);
      });
      const options={key,workspace,mode:mode.value,cols:term.cols,rows:term.rows,driver:driver.value,model:model.value,
        effort:$("effort").value,solo:$("solo").value==="yes",args:$("flags").value.split(/\r?\n/).filter(Boolean)};
      const run=await invoke("console_open",{options});
      if(client?.key!==key){
        // It was ended while it opened.
        await invoke("console_close",{key});
        return;
      }
      follow(run);
      if(!client.done)note.textContent="Interactive session · "+workspace;
      term.onResize(({cols,rows})=>{if(!client?.done)invoke("console_resize",{key,cols,rows}).catch(error);});
      observer.observe(screen);
      term.focus();
    } catch(reason) {
      if(dialog.open)dialog.close();
      await close();
      chat.error(reason);
    } finally {confirmed=false;$("run").disabled=false;}
  };
}
