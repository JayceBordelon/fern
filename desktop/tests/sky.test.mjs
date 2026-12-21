import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";

test("Sky glows animate between paints and keep their phase across pause and resize", async () => {
  globalThis.window = {
    fernPalette: JSON.parse(readFileSync(new URL("../../cli/assets/palette.json", import.meta.url)))
  };
  globalThis.devicePixelRatio = 2;
  globalThis.Path2D = class {};
  let paints = 0, layer;
  const ctx = new Proxy({clearRect() { paints++; }}, {get: (obj, key) => obj[key] ?? (() => {})});
  const nodes = new Set();
  globalThis.document = {createElement: () => ({
    style:{}, getContext: () => ctx, setAttribute() {},
    append(node) { nodes.add(node); }, remove() { nodes.delete(this); },
    animate(frames, options) {
      return this.animation = {
        frames, options, state:"running",
        pause() { this.state = "paused"; }, play() { this.state = "running"; },
        cancel() { this.state = "cancelled"; }
      };
    }
  })};
  const canvas = {clientWidth:48, clientHeight:480, getContext: () => ctx, after(node) { layer = node; }};
  const {sky, pauseGlows} = await import("../ui/art.js");
  sky(canvas, false, 0);
  const [first, second] = nodes;
  const {animation} = first;
  assert.equal(animation.state, "paused");
  assert.equal(animation.options.duration, 48 * 160);
  assert.notEqual(animation.options.delay, second.animation.options.delay);
  assert.notEqual(animation.frames[0].transform, animation.frames[1].transform);
  assert.notEqual(animation.frames[0].opacity, animation.frames[1].opacity);
  pauseGlows(false);
  assert.equal(animation.state, "running");
  sky(canvas, false, .5);
  assert.equal(paints, 1);
  sky(canvas, false, 1);
  assert.equal(paints, 2);
  assert.equal(nodes.size, 2);

  animation.currentTime = 950;
  pauseGlows(true);
  const height = layer.style.height;
  canvas.clientWidth = 24;
  sky(canvas, true, 1);
  assert.notEqual(layer.style.height, height);
  assert.equal(second.animation.state, "cancelled");
  assert.deepEqual([...nodes], [first]);
  canvas.clientWidth = 48;
  sky(canvas, true, 1);
  for (const node of nodes) {
    assert.equal(node.animation.state, "paused");
    assert.equal(node.animation.currentTime, 950);
  }
});

test("Small portraits reuse pixels through unchanged poses, resize without clipping and redraw on theme changes",async()=>{
  globalThis.window={fernPalette:JSON.parse(readFileSync(new URL("../../cli/assets/palette.json",import.meta.url)))};
  globalThis.devicePixelRatio=2;
  globalThis.Path2D=class {};
  let draws=0;
  const ctx=new Proxy({clearRect(){draws++;},createLinearGradient(){return {addColorStop(){}};}},{get:(obj,key)=>obj[key]??(()=>{})});
  const canvas={clientWidth:140,clientHeight:80,getContext:()=>ctx};
  const {portrait}=await import("../ui/sprouts.js");
  portrait(canvas,"Coder",0);
  assert.equal(canvas.width,330);
  for(let n=0;n<100;n++)portrait(canvas,"Coder",0);
  assert.equal(draws,1);
  portrait(canvas,"Coder",1);
  portrait(canvas,"Coder",1,"Tester");
  canvas.clientWidth=310;canvas.clientHeight=180;
  portrait(canvas,"Coder",1,"Tester");
  assert.equal(canvas.width,660);assert.equal(canvas.height,380);
  assert.equal(draws,4);
});
