// History stays in this conversation. No prompt or draft is saved by the menu.
export function promptKeys(field,actions,enabled) {
  const menu=document.getElementById("commands");
  let history=[],index=0,draft="",names=[],cursor=0;
  function hide(){
    menu.hidden=true;field.removeAttribute("aria-activedescendant");
    names=[];menu.replaceChildren();
  }
  function highlight(i){
    cursor=(i+names.length)%names.length;
    const active=menu.children[cursor];
    for(const row of menu.children)row.setAttribute("aria-selected",String(row===active));
    field.setAttribute("aria-activedescendant",active.id);
    active.scrollIntoView({block:"nearest"});
  }
  function select(){
    if(!enabled()||!names.length)return false;
    const name=names[cursor], [,run,whole]=actions[name];
    // What ends something needs its whole name first.
    if(whole&&field.value!=="/"+name){field.value="/"+name;field.oninput();return true;}
    hide();field.value="";field.oninput();run();return true;
  }
  function input(){
    index=history.length;
    hide();
    if(!enabled()||!/^\/[a-z]*$/i.test(field.value))return;
    const query=field.value.slice(1).toLowerCase();
    names=Object.keys(actions).filter(name=>name.startsWith(query));
    if(!names.length)return;
    menu.hidden=false;
    names.forEach((name,i)=>{
      const row=document.createElement("button");
      row.type="button";row.id="cmd-"+name;
      row.setAttribute("role","option");row.tabIndex=-1;
      const label=document.createElement("strong");
      label.textContent="/"+name;
      row.append(label,actions[name][0]);
      row.onpointermove=()=>{if(cursor!==i)highlight(i);};
      row.onmousedown=e=>e.preventDefault();
      row.onclick=()=>{highlight(i);select();};
      menu.append(row);
    });
    highlight(0);
  }
  function keydown(event){
    const {key,shiftKey,metaKey,altKey,ctrlKey}=event;
    if(shiftKey||metaKey||altKey||ctrlKey)return false;
    const direction=key==="ArrowUp"?-1:key==="ArrowDown"?1:0;
    if(names.length){
      if(direction)highlight(cursor+direction);
      else if(key==="Escape")hide();
      else if(key==="Enter"||key==="Tab")select();
      else return false;
    }else if(direction && history.length && field.selectionStart===field.selectionEnd &&
      (direction<0?field.selectionStart===0:field.selectionEnd===field.value.length)){
      const next=Math.max(0,Math.min(history.length,index+direction));
      if(index===next)return false;
      if(index===history.length)draft=field.value;
      field.value=history[next]??draft;
      field.oninput();hide();index=next;
      const pos=direction<0?0:field.value.length;
      field.setSelectionRange(pos,pos);
    }else return false;
    event.preventDefault();return true;
  }
  field.onblur=hide;
  document.addEventListener("pointerdown",e=>{if(!menu.contains(e.target)&&e.target!==field)hide();});
  return {input,keydown,select,hide,
    remember(value){
      if(value && value!==history.at(-1)){
        history.push(value);
        if(history.length>32)history.shift();
      }
      index=history.length;
    },
    clear(){hide();history=[];index=0;draft="";}
  };
}
