// The page loads the real styles and layer without connecting a client or a daemon.
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from "node:fs"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {test} from "node:test";
import {pathToFileURL} from "node:url";
import {findChromium} from "./chromium.mjs"

function checkLayout(Crew,createLayer,wide,tall){
  const errors=[];
  function check(ok,reason){if(!ok)errors.push(reason);}
  check(innerWidth===wide&&innerHeight===tall,"Unexpected viewport "+innerWidth+" by "+innerHeight);
  let codeWorker
  const mount=document.querySelector("#crew"), layer=createLayer(mount,{code:id=>{codeWorker=id}}), crew=new Crew("test")
  const get=selector=>mount.querySelector(selector);
  function checkMessages(){
    for(const node of mount.querySelectorAll('.crew-node[data-id^="w"]')){
      const button=node.querySelector(".crew-messages")
      button.scrollIntoView({block:"nearest"})
      const box=button.getBoundingClientRect()
      const cell=node.getBoundingClientRect(), face=node.querySelector(".crew-avatar").getBoundingClientRect()
      const dismiss=node.querySelector(".crew-dismiss")?.getBoundingClientRect()
      check(button.contains(document.elementFromPoint(box.x+box.width/2,box.y+box.height/2)),
        "Cannot reach messages for "+node.dataset.id)
      check(box.width>0 && box.left>=cell.left && box.right<=cell.right && box.top>=cell.top && box.bottom<=cell.bottom,
        "Messages outside "+node.dataset.id)
      check((box.left>=face.right || box.top>=face.bottom) && (!dismiss || box.bottom<=dismiss.top),
        "Messages overlap a control for "+node.dataset.id)
    }
  }
  function checkFocus(button){
    button.focus();
    const label=button.closest(".crew-node")?.dataset.id||"roster worker";
    check(button.matches(":focus-visible"),"Missing keyboard focus on "+label);
    check([button,button.parentElement].every(node=>getComputedStyle(node).outlineStyle==="none"),"Rectangular worker outline on "+label);
    const avatar=button.querySelector(".crew-avatar"), face=getComputedStyle(avatar);
    check(face.borderRadius==="50%"&&face.outlineStyle==="solid","Missing avatar ring on "+label);
    if(button.classList.contains("crew-hit")){
      const edge=parseFloat(getComputedStyle(avatar,"::after").top);
      check(parseFloat(face.outlineOffset)+edge>=2,"Focus touches the state ring on "+label);
    }
  }
  document.querySelector("#chat").classList.remove("empty");
  document.querySelector("#welcome").hidden=true;
  document.querySelector("#requests").style.height="130px";
  const start=i=>{
    const agent={run_id:"test",agent_id:"w"+i,specialist:"reviewer",access:i===1?"full":null};
    crew.row({agent});
    crew.row({event:{...agent,kind:"agent_start",seq:i}});
  };
  start(1);
  check(mount.getAttribute("aria-label")==="Orchestrator and workers","Wrong live region name");
  const question="Which file? ".repeat(1000)+"\nFinal line";
  crew.message({seq:20,from:"w1",to:"lead",kind:"question",text:question});
  layer.render(crew.view());
  checkFocus(get('[data-id="w1"] button'));
  const reply=get(".crew-ask button");
  reply.focus();
  layer.render(crew.view());
  check(document.activeElement===reply,"Reply lost focus");
  get(".crew-ask button").click();
  const card=get(".crew-card").getBoundingClientRect()
  for(const selector of ['[data-id="w1"] .crew-avatar',".crew-ask button","#message"]){
    check(card.bottom<document.querySelector(selector).getBoundingClientRect().top,"Card covers "+selector)
  }
  for(const selector of [".crew-card",".crew-close",".crew-reply textarea",".crew-reply button"]){
    const rect=get(selector).getBoundingClientRect();
    check(rect.top>=0&&rect.bottom<=tall&&rect.left>=0&&rect.right<=wide,selector+" outside window");
  }
  const quote=get(".crew-quote");
  check(quote.textContent===question,"Missing part of the question");
  check(quote.scrollHeight>quote.clientHeight,"Long question must scroll");
  const editing=get(".crew-reply textarea");
  editing.value="Keep the current file";
  editing.setSelectionRange(5,8);
  crew.row({milestone:{run_id:"test",agent_id:"w1",done:1,total:2,label:"Checking"}});
  layer.render(crew.view());
  check(document.activeElement===editing&&editing.selectionStart===5&&editing.selectionEnd===8&&
    editing.value==="Keep the current file","Reply lost editing focus or selection on redraw");
  const close=get(".crew-close");
  close.focus();
  layer.render(crew.view());
  check(document.activeElement===close,"Close lost focus");
  start(2);
  layer.render(crew.view());
  check(get(".crew-reply textarea").getAttribute("aria-label").includes("w1"),"Ambiguous reply after another reviewer joins");
  layer.close();
  const worker=get('[data-id="w2"] button');
  const faces=[...mount.querySelectorAll(".crew-row .crew-avatar")].map(n=>n.getBoundingClientRect().left)
  check(Math.abs(faces[1]-faces[0]-(faces[2]-faces[1]))<1,"Uneven first gap")
  checkFocus(worker);
  worker.click()
  check(codeWorker==="w2"&&!layer.open,"Worker did not open Code")
  checkMessages()
  // A mouse can toggle a card while its button keeps keyboard focus.
  for(const control of [get(".crew-lead .crew-hit"),get('[data-id="w2"] .crew-messages')]){
    control.focus()
    for(const expanded of ["true","false"]){
      control.dispatchEvent(new PointerEvent("pointerdown",{bubbles:true,pointerType:"mouse"}))
      control.click()
      check(control.ariaExpanded===expanded,"Card button lost its expanded state")
    }
    const ring=control.querySelector(".crew-avatar")||control
    check(document.activeElement===control&&getComputedStyle(ring).outlineStyle==="none",
      "Mouse dismissal left a keyboard ring")
  }
  worker.dispatchEvent(new KeyboardEvent("keydown",{bubbles:true,key:"Tab"}));
  checkFocus(worker);
  layer.show("lead");
  check(get(".crew-card").getAttribute("aria-label")==="Orchestrator","Wrong orchestrator card name");
  checkFocus(get(".crew-row-link"));
  layer.close();
  // Linux draws a classic scrollbar inside the band, which leaves room for 10 workers at 580 wide.
  const capacity=wide===580?10:16
  for(let i=3;i<=capacity;i++){
    start(i);
    if(i===3)crew.row({milestone:{run_id:"test",agent_id:"w3",done:1,total:3,label:"Reviewing changes"}})
    if(i<10)continue;
    layer.render(crew.view());
    const first=get('[data-id="w1"]');
    const label=get(".crew-lead .crew-id"), next=first.querySelector(".crew-id");
    check(label.innerText==="Orchestrator"&&label.scrollWidth<=label.clientWidth&&
      label.getBoundingClientRect().right<next.getBoundingClientRect().left,"Orchestrator name clipped at "+i);
    for(const button of mount.querySelectorAll(".crew-hit"))checkFocus(button);
    check(first?.innerText.includes("! full"),"Missing full access at "+i);
    check(first?.innerText.includes("w1")&&get('[data-id="w2"]').innerText.includes("w2"),"Missing worker IDs at "+i);
    check(mount.querySelectorAll(".crew-node:not(.crew-lead,.crew-more)").length===i,"Missing active workers at "+i);
    check(get(".crew-row").scrollWidth<=mount.clientWidth,"Overflow at "+i);
    check(first.offsetTop===get(".crew-lead").offsetTop && get('[data-id="w'+i+'"]').offsetTop===first.offsetTop,
      "Wrapped too soon at "+i)
    checkMessages()
    const buttons=[...mount.querySelectorAll(".crew-messages")].map(n=>n.getBoundingClientRect().top)
    check(Math.max(...buttons)-Math.min(...buttons)<1,"Uneven message buttons at "+i)
    for(const say of mount.querySelectorAll('[data-id^="w"] .crew-say')){
      check(say.innerText&&say.offsetWidth>0&&say.offsetHeight===16,"Missing one-line status at "+i)
    }
    check(!get(".crew-more button")?.title.includes("finished"),"Active worker described as finished");
  }
  crew.row({agent:{run_id:"test",agent_id:"w1",specialist:"W".repeat(48)}});
  layer.render(crew.view());
  check(get(".crew-ask button").getBoundingClientRect().right<=wide,"Long name pushes Reply off screen");
  get(".crew-ask button").click();
  const draft=get(".crew-reply textarea");
  draft.value="Yes, keep";
  draft.dispatchEvent(new Event("input"));
  crew.message({seq:21,from:"lead",to:"w1",kind:"answer",re:20,text:"Read the diff"});
  layer.render(crew.view());
  check(document.activeElement===get(".crew-card"),"Lead answer moved focus to an action");
  check(get(".crew-draft textarea")?.value==="Yes, keep","Lead answer lost the draft");
  get(".crew-close").click();
  check(document.activeElement===get('[data-id="w1"] button'),"Focus lost when the question is answered");
  const long=Array.from({length:60},(_,i)=>"Line "+i+" of the message.").join("\n");
  crew.message({seq:22,from:"w2",to:"lead",kind:"note",text:"Note\n"+long});
  crew.message({seq:23,from:"w2",to:"lead",kind:"done",status:"idle",text:"Reply\n"+long},{replay:true});
  layer.render(crew.view());
  check(!get('[data-id="w2"]'),"Finished worker still on stage");
  layer.show("lead");
  const finished=get(".crew-finished .crew-row-link");
  check(finished?.innerText.includes("w2"),"Missing Finished list");
  finished?.click();
  check(layer.open==="w2"&&get(".crew-quote")?.textContent.endsWith(long),"Missing archived reply");
  for(const text of mount.querySelectorAll(".crew-quote,.crew-msg p")){
    const title=text.closest(".crew-part").querySelector("h3").textContent;
    const range=document.createRange();
    range.selectNodeContents(text);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
    const selected=getSelection().toString();
    text.scrollTop=400;
    crew.row({milestone:{run_id:"test",agent_id:"w3",label:"Tests",done:1,total:3}});
    layer.render(crew.view());
    check(text.isConnected&&text.scrollTop===400,"Lost scroll in "+title);
    check(selected&&getSelection().toString()===selected,"Lost selection in "+title);
  }
  const old=get(".crew-msg p");
  crew.message({seq:24,from:"lead",to:"w2",kind:"note",text:"Another message"});
  layer.render(crew.view());
  check(old&&get(".crew-msg p")===old&&get(".crew-history").lastElementChild.innerText.includes("Another message"),
    "Appending history replaced earlier messages");
  layer.close();
  const leaving=get('[data-id="w3"]');
  for(const p of crew.message({seq:25,from:"w3",to:"lead",kind:"done",status:"stopped",text:"Stopped"}))layer.pulse(p);
  layer.render(crew.view());
  const pulse=get('.crew-pulse[data-kind="done"]');
  check(leaving.isConnected&&pulse?.dataset.dir==="in","Stopped worker vanished before the return pulse");
  if(pulse){
    pulse.getAnimations()[0].onfinish();
    const exit=leaving.getAnimations().find(animation=>animation.effect.getKeyframes().at(-1).opacity==="0");
    check(get(".crew-lead").classList.contains("is-hit")&&exit,"Exit missing after arrival");
    exit?.onfinish();
    check(!leaving.isConnected,"Stopped worker stayed on stage");
  }
  layer.reset();
  const peers=new Crew("test");
  const startPeer=(id,seq)=>peers.row({event:{run_id:"test",agent_id:id,kind:"agent_start",seq}});
  const send=m=>{for(const p of peers.message(m))layer.pulse(p);};
  const seat=id=>get('.crew-node[data-id="'+id+'"]');
  function checkFlight(kind,from,to,dir){
    const dots=mount.querySelectorAll(".crew-pulse");
    const dot=dots[0];
    check(dots.length===1&&dot.dataset.kind===kind&&dot.dataset.dir===dir,"Wrong "+kind+" pulse or duplicate copy");
    if(!dot||!from||!to)return;
    const flight=dot.getAnimations()[0];
    flight.pause();
    flight.effect.updateTiming({fill:"both"});
    for(const [at,node] of [[0,from],[1,to]]){
      for(const a of node.getAnimations())if(a.animationName==="crew-enter")a.finish();
      flight.currentTime=at*flight.effect.getTiming().duration;
      const rect=dot.getBoundingClientRect(), face=node.querySelector(".crew-avatar").getBoundingClientRect();
      check(Math.abs(rect.left+rect.width/2-face.left-face.width/2)<1&&
        Math.abs(rect.top+rect.height/2-face.top-face.height/2)<1,kind+" missed the avatar at "+at);
      if(node.classList.contains("crew-row-link")){
        dot.style.pointerEvents="auto";
        check(document.elementFromPoint(rect.left+rect.width/2,rect.top+rect.height/2)===dot,
          "Stage clipped the flight to Finished");
      }
    }
    flight.onfinish();
  }
  startPeer("w1",1);startPeer("w2",2);
  send({seq:3,from:"w2",to:"w1",kind:"question",text:"Ready?"});
  send({seq:4,from:"w2",to:"lead",kind:"note",copy_of:3,recipient:"w1",text:"[question to w1, #3] Ready?"});
  peers.row({worker_state:{run_id:"test",agent_id:"w2",state:"waiting",reason:"Waiting for w1's answer"}});
  layer.render(peers.view());
  check(get(".crew-ask").hidden&&seat("w2")?.dataset.state==="waiting","Peer question lost its worker or needs Reply");
  check(["w1","w2"].every(id=>seat(id)?.classList.contains("is-lit"))&&!seat("lead").classList.contains("is-lit"),
    "Peer exchange should light both workers only");
  checkFlight("question",seat("w2"),seat("w1"),"in");
  send({seq:5,from:"w1",to:"w2",kind:"answer",text:"Yes",re:3});
  layer.render(peers.view());
  checkFlight("answer",seat("w1"),seat("w2"),"out");
  peers.message({seq:6,from:"w2",to:"lead",kind:"done",status:"idle",text:"OK"},{replay:true});
  layer.render(peers.view());
  layer.show("lead");
  const entry=get(".crew-finished .crew-row-link");
  entry.scrollIntoView({block:"nearest"})
  send({seq:7,from:"w1",to:"w2",kind:"note",text:"Thanks"});
  layer.render(peers.view());
  check(!seat("w2")&&entry?.classList.contains("is-lit"),"Finished worker should light in the list only");
  checkFlight("note",seat("w1"),entry,"in");
  layer.close();
  send({seq:8,from:"w1",to:"w2",kind:"note",text:"Resume"});
  startPeer("w2",9);
  layer.render(peers.view());
  check(seat("w2")?.dataset.state==="working","Resumed worker missing");
  checkFlight("note",seat("w1"),seat("w2"),"out");
  send({seq:10,from:"w2",to:"lead",kind:"question",escalated_from:3,text:"No answer"});
  layer.render(peers.view());
  check(!get(".crew-ask").hidden,"Escalation missing Reply");
  checkFlight("question",seat("w2"),seat("lead"),"in");
  layer.reset();
  const crowd=new Crew("test");
  const agent=i=>({run_id:"test",agent_id:"w"+i});
  function inBand(selector){
    const node=get(selector), box=get(".crew-band").getBoundingClientRect();
    const rect=node?.getBoundingClientRect();
    return node?.checkVisibility()&&rect.width>0&&rect.left>=box.left&&rect.right<=box.right&&
      rect.top>=0&&rect.bottom<=tall;
  }
  for(let i=1;i<=20;i++){
    const full=[12,14,20].includes(i);
    crowd.row({agent:{...agent(i),access:full?"full":null}});
    crowd.row({event:{...agent(i),kind:"agent_start",seq:i*2}});
    if([11,13,19].includes(i))crowd.message({seq:i*2+1,from:"w"+i,to:"lead",kind:"question",text:"Build?"});
    if(!full)continue;
    crowd.row({milestone:{...agent(i),done:3,total:11,label:"Test"}});
    layer.render(crowd.view());
    const band=get(".crew-band"), count=mount.querySelectorAll(".crew-node:not(.crew-lead,.crew-more)").length;
    check(band.scrollWidth<=band.clientWidth,"Band overflows at "+i);
    check(inBand('[data-id="w'+i+'"] .crew-full'),"Offscreen access warning at "+i);
    check(inBand('[data-id="w'+i+'"] .crew-chip'),"Missing progress at "+i);
    check(inBand('[data-id="w'+(i-1)+'"] .crew-badge'),"Offscreen waiting badge at "+i);
    if(wide===580||i===20){
      const more=get(".crew-more button");
      check(count<i&&more?.innerText.includes("+"+(i-count))&&inBand(".crew-more"),"Missing folded count at "+i);
      more?.click();
      check(mount.querySelectorAll(".crew-row-link").length===i,"Incomplete roster at "+i);
      layer.close();
    }
  }
  check(!seat("w1")&&!seat("w2"),"Expected both peers to be folded");
  for(const p of crowd.message({seq:41,from:"w1",to:"w2",kind:"note",text:"Ready"}))layer.pulse(p);
  layer.render(crowd.view());
  check(seat("w1")&&seat("w2"),"Peer exchange hidden by More");
  checkFlight("note",seat("w1"),seat("w2"),"out");
  for(let i=1;i<=20;i++)crowd.row({agent:{...agent(i),access:"full"}});
  layer.render(crowd.view());
  for(let i=1;i<=20;i++)check(inBand('[data-id="w'+i+'"] .crew-full'),"Crowd hides full access for w"+i);
  crowd.message({seq:50,from:"w20",to:"lead",kind:"done",status:"failed",text:"Missing fixture"});
  layer.render(crowd.view());
  const dismiss=get('[data-id="w20"] .crew-dismiss');
  checkMessages()
  check(document.querySelector("#composer").getBoundingClientRect().bottom<=tall,"Crowd pushed composer offscreen")
  check(get(".crew-ask button").getBoundingClientRect().bottom<=tall,"Crowd pushed Reply offscreen")
  check(inBand('[data-id="w20"] .crew-dismiss'),"Failure dismissal offscreen");
  if(dismiss){
    dismiss.scrollIntoView({block:"nearest"})
    const box=dismiss.getBoundingClientRect();
    check(document.elementFromPoint(box.x+box.width/2,box.y+box.height/2)===dismiss,"Cannot reach dismissal")
    check(box.width>=24&&box.height>=24&&box.top>=get('[data-id="w20"] .crew-hit').getBoundingClientRect().bottom,
      "Dismiss overlaps the compact worker button");
    dismiss.focus();dismiss.click();
    check(!get('[data-id="w20"]')&&document.activeElement===get(".crew-lead .crew-hit"),"Failed worker did not dismiss cleanly");
    layer.show("lead");
    check(get(".crew-finished")?.innerText.includes("w20"),"Dismiss lost the failure");
    const link=get(".crew-finished .crew-row-link");
    link.scrollIntoView({block:"nearest"});
    for(const p of crowd.message({seq:51,from:"w2",to:"w20",kind:"note",text:"Ready"}))layer.pulse(p);
    layer.render(crowd.view());
    check(link.classList.contains("is-lit"),"Crowded stage missed the visible Finished entry");
    checkFlight("note",seat("w2"),link,"in");
    layer.close();
  }
  const last=get('[data-id="w19"]');
  for(const p of crowd.message({seq:52,from:"w19",to:"lead",kind:"done",status:"idle",text:"Ready"}))layer.pulse(p);
  layer.render(crowd.view());
  const wrapped=get('.crew-pulse[data-kind="done"]');
  check(wrapped&&last.offsetTop>get(".crew-lead").offsetTop,"Missing return from the second row");
  checkFlight("done",last,get(".crew-lead"),"in");
  check(last.getAnimations().some(a=>a.effect.getKeyframes().at(-1).opacity==="0"),"Missing exit on the second row");
  layer.reset();
  const small=new Crew("test");
  for(let i=1;i<=(wide===580?3:5);i++)small.row({event:{...agent(i),kind:"agent_start",seq:i}});
  small.row({agent:{...agent(2),specialist:"reviewer"}});
  small.message({seq:6,from:"w2",to:"lead",kind:"done",status:"failed",text:"Check failed"});
  layer.render(small.view());
  for(const say of mount.querySelectorAll('[data-id^="w"] .crew-say')){
    check(say.offsetWidth>0&&say.offsetHeight===16,"Missing compact status")
  }
  checkMessages()
  const name=get('[data-id="w2"] .crew-name span').getBoundingClientRect();
  const button=get(".crew-dismiss").getBoundingClientRect();
  check(button.left>=name.right&&button.left-name.right<=12&&button.top<=name.top&&button.bottom>=name.bottom,
    "Dismiss is separated from the worker name");
  // Claude subagents carry long hex ids. People read s1, s2, ... and lookups keep the real ids.
  layer.reset();
  const subagents=["afdd8e1eb5321a4c","b07e2d9f4a6c81e3","c4e91f07d2a8b56d"];
  const aliased=new Crew("test");
  subagents.forEach((id,i)=>{
    aliased.row({agent:{run_id:"test",agent_id:id,specialist:"general-purpose"}});
    aliased.row({event:{run_id:"test",agent_id:id,kind:"agent_start",seq:i+1}});
  });
  aliased.row({agent:{run_id:"test",agent_id:"w1",specialist:"general-purpose"}});
  aliased.row({event:{run_id:"test",agent_id:"w1",kind:"agent_start",seq:4}});
  layer.render(aliased.view());
  const labelOf=id=>get('[data-id="'+id+'"] .crew-name')?.textContent;
  check(labelOf(subagents[0])==="s1 · General-purpose"&&labelOf(subagents[1])==="s2 · General-purpose"&&labelOf(subagents[2])==="s3 · General-purpose",
    "Subagents not labeled s1, s2, s3");
  check(labelOf("w1")==="w1 · General-purpose","Fern worker lost its id");
  check(get('[data-id="'+subagents[0]+'"] .crew-id')?.textContent==="s1","Compact label shows the hex id");
  const leaks=hex=>[...mount.querySelectorAll("*")].some(node=>node.textContent.includes(hex)||
    [node.title,node.getAttribute("aria-label")].some(text=>text?.includes(hex)));
  check(subagents.every(hex=>!leaks(hex)),"Hex id shown to a person");
  get('[data-id="'+subagents[1]+'"] .crew-hit').click();
  check(layer.open===subagents[1],"Lookup did not use the real agent id");
  check(get(".crew-card")?.getAttribute("aria-label")==="s2 · General-purpose","Card not named by alias");
  layer.close();
  aliased.row({event:{run_id:"test",agent_id:subagents[2],kind:"agent_end",ok:true,seq:9}},{replay:true});
  layer.render(aliased.view());
  layer.show("lead");
  check(get(".crew-finished")?.textContent.includes("s3 · General-purpose")&&!leaks(subagents[2]),"Finished list shows the hex id");
  layer.close();
  parent.document.body.textContent=errors.join(", ")||"Layout passed";
}

const chrome=findChromium();
const skip=chrome?false:"No Chromium found. Set CHROME_BIN to run the worker layout tests.";
for(const [width,height] of [[580,480],[1160,800]]){
  test("Worker layout at "+width+" by "+height,{skip},t=>{
    const root=mkdtempSync(join(tmpdir(),"fern-live-"));
    t.after(()=>rmSync(root,{force:true,recursive:true,maxRetries:10,retryDelay:100}));
    const ui=new URL("../ui/",import.meta.url);
    const page=readFileSync(new URL("index.html",ui),"utf8")
      .replace("<head>",'<head><base href="'+ui.href+'">')
      .replace(/<script[^>]*><\/script>/g,"")
      .replace("</body>",`<script>window.fernPalette=${readFileSync(new URL("../../cli/assets/palette.json",ui),"utf8")}</script>
      <script type="module">
        import {colors} from "./palette.js"
        import {Crew} from "./crew.js"
        import {createLayer} from "./live.js"
        for(const [name,value] of Object.entries(colors))document.documentElement.style.setProperty("--"+name,value);
        (${checkLayout})(Crew,createLayer,${width},${height})
      </script></body>`);
    // Size the viewport independently of the host's browser toolbar.
    const file=join(root,"window.html");
    writeFileSync(join(root,"layout.html"),page);
    writeFileSync(file,`<iframe width="${width}" height="${height}" src="layout.html"></iframe>`);
    const html=execFileSync(chrome,[
      // Hosts with reduce motion turned on, such as macOS CI runners, would hide the pulses this test checks.
      "--force-prefers-no-reduced-motion",
      "--headless","--disable-background-networking","--disable-sync","--no-first-run","--use-mock-keychain",
      "--allow-file-access-from-files","--user-data-dir="+join(root,"profile"),"--disable-extensions",
      "--dump-dom",pathToFileURL(file).href
    ],{encoding:"utf8",stdio:"pipe",timeout:60000,env:{...process.env,HOME:root,FERN_HOME:join(root,"fern")}});
    assert.equal(html.match(/<body[^>]*>([^<]*)/)?.[1].trim(),"Layout passed");
  });
}
