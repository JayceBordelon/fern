// Run with CHROME_BIN set to a Chromium executable and node --test tests/live-layout.mjs.
// The page loads the real styles and layer without connecting a client or a daemon.
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {pathToFileURL} from "node:url";

function checkLayout(Crew,createLayer,wide,tall){
  const errors=[];
  function check(ok,reason){if(!ok)errors.push(reason);}
  check(innerWidth===wide&&innerHeight===tall,"Unexpected viewport "+innerWidth+" by "+innerHeight);
  const mount=document.querySelector("#crew"), layer=createLayer(mount), crew=new Crew("test");
  const get=selector=>mount.querySelector(selector);
  document.querySelector("#chat").classList.remove("empty");
  document.querySelector("#welcome").hidden=true;
  document.querySelector("#requests").style.height="130px";
  const start=i=>{
    const agent={run_id:"test",agent_id:"w"+i,specialist:"reviewer",access:i===1?"full":null};
    crew.row({agent});
    crew.row({event:{...agent,kind:"agent_start",seq:i}});
  };
  start(1);
  crew.message({seq:20,from:"w1",to:"lead",kind:"question",text:"Which file? ".repeat(120)});
  layer.render(crew.view());
  const reply=get(".crew-ask button");
  reply.focus();
  layer.render(crew.view());
  check(document.activeElement===reply,"Reply lost focus");
  get(".crew-ask button").click();
  for(const selector of [".crew-card",".crew-close",".crew-reply textarea",".crew-reply button"]){
    const rect=get(selector).getBoundingClientRect();
    check(rect.top>=0&&rect.bottom<=tall&&rect.left>=0&&rect.right<=wide,selector+" outside window");
  }
  const quote=get(".crew-quote");
  check(quote.scrollHeight>quote.clientHeight,"Long question must scroll");
  const close=get(".crew-close");
  close.focus();
  layer.render(crew.view());
  check(document.activeElement===close,"Close lost focus");
  parent.document.body.textContent=errors.join(", ")||"Layout passed";
}

for(const [width,height] of [[580,480],[1160,800]]){
  test("Worker layout at "+width+" by "+height,t=>{
    const root=mkdtempSync(join(tmpdir(),"fern-live-"));
    t.after(()=>rmSync(root,{force:true,recursive:true}));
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
    const html=execFileSync(process.env.CHROME_BIN,[
      "--headless","--disable-background-networking","--disable-sync","--no-first-run","--use-mock-keychain",
      "--allow-file-access-from-files","--user-data-dir="+join(root,"profile"),"--disable-extensions",
      "--dump-dom",pathToFileURL(file).href
    ],{encoding:"utf8",stdio:"pipe",timeout:20000,env:{...process.env,HOME:root,FERN_HOME:join(root,"fern")}});
    assert.equal(html.match(/<body[^>]*>([^<]*)/)?.[1].trim(),"Layout passed");
  });
}
