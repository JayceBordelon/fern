import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {render} from "../scripts/dock-icons.mjs";

function luminance([r,g,b]){
  const linear=[r,g,b].map(n=>n<=10 ? n/3294.6 : ((n/255+.055)/1.055)**2.4);
  return .2126*linear[0]+.7152*linear[1]+.0722*linear[2];
}

for(const mode of ["light","dark"])test(mode+" Dock artwork stays legible at 32 pixels",()=>{
  assert.deepEqual(render(mode).asPng(),readFileSync(new URL("../ui/dock/"+mode+".png",import.meta.url)));
  const {pixels}=render(mode,32);
  const pixel=(x,y)=>pixels.subarray(4*(32*y+x),4*(32*y+x+1));
  assert.equal(pixel(0,0)[3],0);
  const stem=luminance(pixel(14,22)),tile=luminance(pixel(18,22));
  assert.equal(stem<tile,mode==="light");
  assert.ok((Math.max(stem,tile)+.05)/(Math.min(stem,tile)+.05)>4.5);
});
