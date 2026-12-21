import { colors as c, themes } from "./palette.js";

export function tone(name) {
  return themes[name]?.[1] ?? c.sprout;
}

function dot(ctx, x, y, radius, color) {
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.arc(x, y, radius, 0, Math.PI * 2);
  ctx.fill();
}

function glint(ctx, x, y, size, color) {
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(size, size);
  ctx.fillStyle = color;
  ctx.fill(new Path2D("M0 -1Q.1 -.1 .82 0Q.1 .1 0 1Q-.1 .1 -.82 0Q-.1 -.1 0 -1"));
  ctx.restore();
}

export function moon(canvas) {
  canvas.width = 84;
  canvas.height = 72;
  const ctx = canvas.getContext("2d");
  ctx.scale(3, 3);
  ctx.fillStyle = c.cream;
  ctx.fill(new Path2D("M10 1A11 11 0 1 0 22 18Q6 19 10 1"));
  glint(ctx, 19, 7, 4, c.cream);
  dot(ctx, 25, 2.5, 1.5, c.cream);
}

function frond(ctx, x, y, angle, scale, stem, leaf) {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(angle);
  ctx.scale(scale, scale);
  ctx.lineCap = "round";
  ctx.lineWidth = 2.5;
  ctx.strokeStyle = stem;
  ctx.stroke(new Path2D("M0 0Q-2 -40 9 -65"));
  for (let j=0; j<6; j++) {
    for (const d of [-1, 1]) {
      ctx.save();
      ctx.translate(j*j*.28, -j*9-6+(d>0?2:0));
      const k=1.2-j*.1;
      ctx.scale(d*k, k);
      ctx.fillStyle = j>2 ? leaf : stem;
      ctx.fill(new Path2D("M0 0Q-1 -13 17 -15Q15 -2 0 0"));
      ctx.restore();
    }
  }
  ctx.fillStyle = leaf;
  ctx.fill(new Path2D("M7 -59Q4 -74 18 -80Q18 -66 7 -59"));
  ctx.restore();
}

export function idleFern(canvas) {
  canvas.width = 520;
  canvas.height = 320;
  const ctx = canvas.getContext("2d");
  ctx.scale(2,2);
  ctx.fillStyle = c.soil;
  ctx.beginPath();
  ctx.ellipse(130,136,104,9,0,0,Math.PI*2);
  ctx.fill();
  for (const d of [-1,1]) {
    frond(ctx,130+d*32,136,d*.89,1,c.moss,c.green);
    frond(ctx,130+d*12,136,d*.49,1.18,c.green,c.frond);
  }
  frond(ctx,123,137,-.13,1.46,c.frond,c.sprout);
  glint(ctx,62,51,7,c.cream);
  glint(ctx,202,70,5,c.mint);
  glint(ctx,185,32,9,c.cream);
}

// Interpolate the original 48-tick orbit without redrawing the sky between ticks.
const period = 48 * 160;
const orbit = Array.from({length:49}, (_, i) => {
  const phase = i * Math.PI / 24;
  return {
    transform: `translate3d(${10*Math.sin(phase)}px,${6*Math.cos(phase)}px,0)`,
    opacity: 3 * (.11 + .1*Math.cos(phase*2)),
  };
});
const glows = [];
let layer, glowsPaused = true;

export function pauseGlows(paused) {
  if (glowsPaused === paused) return;
  glowsPaused = paused;
  for (const {animation} of glows) {
    if (paused) animation.pause();
    else animation.play();
  }
}

function placeGlows(canvas, width, height, random) {
  if (!layer) {
    layer = document.createElement("div");
    layer.setAttribute("aria-hidden", "true");
    layer.style.cssText = "position:absolute;inset:auto 0 0;max-height:100%;overflow:hidden;z-index:-1;pointer-events:none";
    canvas.after(layer);
  }
  layer.style.height = height + 10 + "px";
  const count = Math.min(160, Math.ceil(width/24));
  while (glows.length > count) {
    const {node, animation} = glows.pop();
    animation.cancel();
    node.remove();
  }
  for (let j=0; j<count; j++) {
    if (!glows[j]) {
      const node = document.createElement("span");
      node.style.cssText = `position:absolute;width:8px;height:8px;border-radius:50%;
        background:radial-gradient(circle,var(--sprout) 1.1px,color-mix(in srgb,var(--frond) 33.33%,transparent) 1.7px)`;
      layer.append(node);
      const animation = node.animate(orbit, {
        duration: period, iterations: Infinity, delay: -period * (j*5 % (2*Math.PI)) / (2*Math.PI),
      });
      animation.currentTime = glows[0]?.animation.currentTime ?? 0;
      if (glowsPaused) animation.pause();
      glows.push({node, animation});
    }
    const {node} = glows[j];
    node.style.left = random()*width - 4 + "px";
    node.style.bottom = random()*height - 4 + "px";
  }
}

let backdrop, lastTick;
export function sky(canvas, idle, tick) {
  const w=canvas.clientWidth || innerWidth, h=canvas.clientHeight || innerHeight, ratio=Math.min(2,devicePixelRatio);
  const key=[w,h,ratio,idle].join("/");
  let seed=7541;
  const random=()=>((seed=(Math.imul(1664525,seed)+1013904223)>>>0)/4294967296);
  const changed = backdrop?.key !== key;
  if (changed) {
    const ground = document.createElement("canvas");
    canvas.width=ground.width=Math.ceil(w*ratio);
    canvas.height=ground.height=Math.ceil(h*ratio);
    const ctx=ground.getContext("2d");
    ctx.scale(ratio,ratio);
    const height=idle?h*.083:32;
    for (const [j, color] of [c.hills,c.grove,c.bank].entries()) {
      ctx.beginPath();
      ctx.moveTo(0,h);
      for (let x=0;x<=w+3;x+=3) {
        const y=h-height*(1-j*.36+.21*Math.sin(x*.017+j*2)+.18*Math.cos(x*.025-j));
        ctx.lineTo(x,y);
        if (random()>.88) frond(ctx,x,y+9,random()-.5,(idle?.22:.10)*(1+random()),c.fern,c.frondTip);
      }
      ctx.lineTo(w,h);
      ctx.fillStyle=color;
      ctx.fill();
    }
    backdrop={key,ground,height};
  } else if (lastTick===Math.floor(tick)) return;
  lastTick=Math.floor(tick);
  const ctx=canvas.getContext("2d");
  ctx.setTransform(ratio,0,0,ratio,0,0);
  ctx.clearRect(0,0,w,h);
  ctx.globalAlpha=idle ? .88 : .5;
  ctx.drawImage(backdrop.ground,0,0,w,h);
  seed=1191;
  for (let j=0;j<w*h/3950;j++) {
    const x=random()*w, y=random()*h, s=random();
    ctx.globalAlpha=(.21+.13*Math.sin((tick+j*4)*Math.PI/12))*(x<w*.6?.62:1);
    if (s>.945) glint(ctx,x,y,5,c.sparkle);
    else dot(ctx,x,y,.5+s*.65,s<.25?c.cream:c.stars);
  }
  if (changed) placeGlows(canvas, w, backdrop.height+55, random);
  ctx.globalAlpha=1;
}
