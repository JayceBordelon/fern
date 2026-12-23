import assert from "node:assert/strict";
import {test} from "node:test";

test("Only the Intel app on Apple silicon links the other download",async()=>{
  for(const [answer,hidden] of [[async()=>true,false],[async()=>false,true],[async()=>{throw "gone";},true]]){
    const span={textContent:"This is the Intel version of Fern."}, button={}, calls=[];
    const line={hidden:true,querySelector:tag=>tag==="button"?button:span};
    globalThis.document={getElementById:id=>id==="translated"?line:assert.fail(id)};
    globalThis.window={__TAURI__:{core:{invoke:name=>{
      calls.push(name);
      return name==="translated"?answer():Promise.reject("Could not open the download in your browser.");
    }}}};
    await import("../ui/translated.js?"+calls.length+hidden+String(answer).length);
    assert.equal(line.hidden,hidden);
    await button.onclick();
    assert.deepEqual(calls,["translated","download_native"]);
    assert.equal(span.textContent,"Could not open the download in your browser.");
  }
});
