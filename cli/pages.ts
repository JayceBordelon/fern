// Self-contained browser pages for Fern sign-in, served only on 127.0.0.1.
// Renders the real braille garden from cli/draw/garden.ts with colors from cli/draw/tokens.ts.
import { FRAME_MS, GARDEN, act, drawGarden, regrounded, sceneSize, seeded } from './draw/garden'
import type { Arms, Behavior, Garden, Legs, Shot, Size } from './draw/garden'
import { BACKGROUND, CROZIER, DIM, DONE_MARK, EMBER, FROND, LINE, SECONDARY, SPROUT, TEXT, TOKENS, WILT_MARK } from './draw/tokens'

export type Choices = { memory: boolean; traces: boolean }

export const CHOICES = [
  {
    purpose: 'memory',
    name: 'Personalization',
    about: 'Fern remembers how you like to work.',
    details: 'Saves your preferences, like how you want code written and which tools you reach for, to your account. Every session on every machine starts out knowing them.',
  },
  {
    purpose: 'traces',
    name: 'Routing optimization',
    about: 'Fern learns which models do your work best for less.',
    details: 'Saves the task type, harness, model, effort, cost and result. For failed tasks, Fern also saves the reason and step sequence, including tool names, outcomes, error codes, token counts and timing. It never saves task content, prompts, replies, code, files, paths, tool arguments or output. Fern analyzes results from all users together, without identities, to find which models fail at which tasks.',
  },
] as const

const SCENE_SIZE: Size = sceneSize(60, 20)!
const GAIT: readonly Legs[] = ['stride', 'pass', 'stride', 'reach']
const SWING: readonly Arms[] = ['swing', 'rest', 'swang', 'rest']
const LEAD_POOL: readonly Behavior[] = ['stroll', 'water', 'mist', 'unroll']
const EXTRA_POOL: readonly Behavior[] = ['stroll', 'water', 'mist', 'unroll', 'firefly', 'hum', 'stretch', 'rain']
const TONE_NAMES = new Map(Object.entries(TOKENS).map(([name, tone]) => [tone, name]))
const MAX_REST_MS = 1400
const WAVE_MS = 220

const HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'none'; font-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
} as const

export const WORDMARK = `<svg class="mark" viewBox="4 0 208.5 64" role="img" aria-label="fern"><title>fern</title><g><path d="M26 53.5V25.5A14 14 0 0 1 40 11.5A10 10 0 0 1 50 21.5A7 7 0 0 1 43 28.5A4.5 4.5 0 0 1 39.82 27.18" fill="none" stroke="${FROND.hex}" stroke-width="7" stroke-linecap="round" stroke-linejoin="round"/><path d="M26 49Q19.96 40.66 9.69 41.39Q15.73 49.73 26 49ZM26 40.5Q21.79 33.51 13.64 33.93Q17.85 40.92 26 40.5ZM26 33Q23.32 27.64 17.34 28Q20.02 33.36 26 33Z" fill="${FROND.hex}"/><circle cx="39.82" cy="27.18" r="4.3" fill="${CROZIER.hex}"/></g><path d="M82 53.5V21.5A10 10 0 0 1 92 11.5H95M74 25.5H90M104 39.5H132A14 14 0 1 0 128.4 48.87M147 53.5V38.5A13 13 0 0 1 160 25.5H162M175 53.5V25.5M175 39.5A14 14 0 0 1 203 39.5V53.5" fill="none" stroke="${FROND.hex}" stroke-width="7" stroke-linecap="round" stroke-linejoin="round"/></svg>`

type Run = [string, number]
type Frame = [number, number[]]
type SceneData = { p: string[]; r: Run[][]; m: Frame[]; d?: Frame[] }

export const escapeHtml = (text: string) => text.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)

export const safeJson = (value: unknown) =>
  JSON.stringify(value)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029')

export function randomSeed() {
  return Math.floor(Math.random() * 2 ** 32)
}

function walkHome(from: Garden, targetX: number): Shot[] {
  const shots: Shot[] = []
  let g = from
  if (g.me.x !== targetX) {
    const dir: 1 | -1 = targetX < g.me.x ? -1 : 1
    for (let i = 0; g.me.x !== targetX; i++) {
      g = { ...g, me: { ...g.me, x: g.me.x + dir, facing: dir, legs: GAIT[i % 4]!, arms: SWING[i % 4]!, lean: i % 2 === 0 ? -1 : 0, face: 'open', gx: 0, gy: 0, tool: undefined, hand: undefined } }
      shots.push({ garden: g, ms: FRAME_MS })
    }
  }
  if (g.me.facing !== 1 || g.me.legs !== 'stand' || g.me.arms !== 'rest' || g.me.face !== 'open') {
    g = { ...g, me: { ...g.me, facing: 1, legs: 'stand', arms: 'rest', lean: 0, face: 'open', gx: 0, gy: 0, tool: undefined, hand: undefined } }
    shots.push({ garden: g, ms: 850 })
  }
  return shots
}

export function consentShots(seed: number): Shot[] {
  const random = seeded(seed)
  const home = regrounded(GARDEN, SCENE_SIZE)
  const first = LEAD_POOL[Math.floor(random() * LEAD_POOL.length)]!
  const rest = EXTRA_POOL.filter(one => one !== first)
  const chosen: Behavior[] = [first]
  for (let i = 0; i < 2; i++) chosen.push(rest.splice(Math.floor(random() * rest.length), 1)[0]!)
  let g = home
  const shots: Shot[] = [{ garden: home, ms: 550 }]
  for (const name of chosen) {
    const next = act(g, SCENE_SIZE, random, name)
    for (const s of next) shots.push({ garden: s.garden, ms: Math.min(s.ms, MAX_REST_MS) })
    g = next.at(-1)?.garden ?? g
  }
  shots.push(...walkHome(g, home.me.x))
  return shots
}

function doneShots(): Shot[] {
  const home = regrounded(GARDEN, SCENE_SIZE)
  const cx = home.me.x + 10
  const sparks = [{ x: cx - 12, y: 38 }, { x: cx + 12, y: 38 }, { x: cx, y: 30 }]
  return [
    { garden: { ...home, me: { ...home.me, face: 'happy', arms: 'wave', lean: 1 } }, ms: WAVE_MS },
    ...[2, 4, 5, 4, 2, 0].map(hop => ({
      garden: {
        ...home,
        fern: { ...home.fern, perk: hop >= 4 ? 0.5 : 0 },
        sparks: hop >= 4 ? sparks : [],
        me: { ...home.me, hop, legs: (hop > 0 ? 'pass' : 'stand') as Legs, arms: (hop > 0 ? 'up' : 'rest') as Arms, face: 'happy' as const, lean: hop > 2 ? 1 : 0 },
      },
      ms: FRAME_MS,
    })),
    ...Array.from({ length: 8 }, (_, k) => ({
      garden: { ...home, me: { ...home.me, face: 'happy' as const, arms: (k % 2 === 0 ? 'wave' : 'wag') as Arms, lean: k % 2 === 0 ? 1 : 0 } },
      ms: WAVE_MS,
    })),
    { garden: { ...home, me: { ...home.me, face: 'happy', arms: 'rest', lean: 0 } }, ms: 1200 },
    { garden: { ...home, me: { ...home.me, face: 'blink', arms: 'rest', lean: 0 } }, ms: 160 },
    { garden: { ...home, me: { ...home.me, face: 'happy', arms: 'rest', lean: 0 } }, ms: 850 },
  ]
}

function errorShots(): Shot[] {
  const home = regrounded(GARDEN, SCENE_SIZE)
  return [
    { garden: { ...home, me: { ...home.me, face: 'worried', gx: 0, gy: -1 } }, ms: 1400 },
    ...Array.from({ length: 4 }, (_, k) => ({
      garden: { ...home, me: { ...home.me, face: 'worried' as const, gx: k % 2 === 0 ? -1 : 1, gy: 1, lean: k % 2 === 0 ? -1 : 1 } },
      ms: 210,
    })),
    { garden: { ...home, me: { ...home.me, face: 'worried', gx: 0, gy: 1, lean: 0 } }, ms: 1100 },
    { garden: { ...home, me: { ...home.me, face: 'blink', gx: 0, gy: 0, lean: 0 } }, ms: 160 },
  ]
}

export function notFoundShots(): Shot[] {
  const home = regrounded({ ...GARDEN, fern: { ...GARDEN.fern, bare: true } }, SCENE_SIZE)
  const shots: Shot[] = []
  let g: Garden = { ...home, me: { ...home.me, facing: 1, legs: 'stand', arms: 'rest', face: 'open', gx: 1, gy: 1, lean: 0 } }
  const push = (me: Partial<Garden['me']>, ms = FRAME_MS) => {
    g = { ...g, me: { ...g.me, ...me } }
    shots.push({ garden: g, ms })
  }
  const walkTo = (targetX: number) => {
    const dir: 1 | -1 = targetX < g.me.x ? -1 : 1
    for (let i = 0; g.me.x !== targetX; i++) {
      const step = Math.min(2, Math.abs(targetX - g.me.x)) * dir
      push({ x: g.me.x + step, facing: dir, legs: GAIT[i % 4]!, arms: SWING[i % 4]!, lean: i % 2 === 0 ? -1 : 0, face: 'open', gx: 1, gy: 1, tool: undefined, hand: undefined })
    }
    push({ legs: 'stand', arms: 'rest', lean: 0, gx: 1, gy: 1 }, 320)
  }

  // Stand beside the bare mound, glance up where the fern would be, then frown at the empty soil.
  shots.push({ garden: g, ms: 950 })
  push({ face: 'blink' }, 160)
  push({ face: 'open', gx: 1, gy: -1 }, 750)
  push({ face: 'worried', gx: 1, gy: 1, lean: -1 }, 850)
  push({ lean: 0 }, 240)

  // Walk to the mound edge and kneel to inspect the empty patch.
  walkTo(42)
  push({ legs: 'kneel', arms: 'palm', face: 'worried', gx: 1, gy: 1 }, 900)
  push({ legs: 'stand', arms: 'rest', face: 'open', gx: 1, gy: 1 }, 260)

  // Cross the bare mound to the far side and look back and around.
  walkTo(78)
  push({ facing: -1, face: 'open', gx: 1, gy: 1 }, 650)
  push({ gx: -1, gy: 0 }, 650)
  push({ face: 'worried', gx: 0, gy: -1 }, 700)
  for (let k = 0; k < 4; k++) {
    push({ face: 'worried', gx: k % 2 === 0 ? -1 : 1, gy: 1, lean: k % 2 === 0 ? -1 : 1 }, 200)
  }
  push({ face: 'blink', gx: 1, gy: 1, lean: 0 }, 160)
  push({ face: 'open', gx: 1, gy: 1 }, 420)

  // Return home to loop smoothly.
  walkTo(home.me.x)
  push({ facing: 1, face: 'open', gx: 1, gy: 1, lean: 0 }, 700)
  return shots
}

export function packScene(main: Shot[], done?: Shot[], trimTop = 0): SceneData {
  const p: string[] = []
  const palMap = new Map<string, number>()
  const r: Run[][] = []
  const rowMap = new Map<string, number>()
  const encode = (shots: Shot[]): Frame[] =>
    shots.map(shot => {
      const idxs = drawGarden(shot.garden, SCENE_SIZE).slice(trimTop).map(row => {
        const runs: Run[] = row.map(([text, tone]) => {
          if (tone === undefined) return [text, -1]
          const name = TONE_NAMES.get(tone)
          const hex = name ? TOKENS[name as keyof typeof TOKENS].hex : tone.hex
          let ci = palMap.get(hex)
          if (ci === undefined) {
            ci = p.length
            p.push(hex)
            palMap.set(hex, ci)
          }
          return [text, ci]
        })
        while (runs.length > 0 && runs.at(-1)![1] === -1) runs.pop()
        const key = JSON.stringify(runs)
        let ri = rowMap.get(key)
        if (ri === undefined) {
          ri = r.length
          r.push(runs)
          rowMap.set(key, ri)
        }
        return ri
      })
      return [shot.ms, idxs]
    })
  const m = encode(main)
  return done === undefined ? { p, r, m } : { p, r, m, d: encode(done) }
}

export const CSS = `*,*::before,*::after{box-sizing:border-box}
html{color-scheme:dark;background:${BACKGROUND.hex}}
body{margin:0;min-height:100svh;background:${BACKGROUND.hex};color:${TEXT.hex};font-family:ui-monospace,'SFMono-Regular',Menlo,Monaco,Consolas,'Liberation Mono',monospace;font-size:14px;line-height:1.55;-webkit-font-smoothing:antialiased;display:flex;align-items:center;justify-content:center;padding:32px 16px 40px}
.shell{width:100%;max-width:612px;min-width:0;display:flex;flex-direction:column;gap:22px;animation:enter 220ms ease-out both}
@keyframes enter{from{opacity:0;transform:translateY(5px)}to{opacity:1;transform:none}}
.top{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:0 2px}
.mark{display:block;height:26px;width:auto}
.badge{font-size:12px;color:${DIM.hex};letter-spacing:0.02em}
.badge.ok{color:${FROND.hex}}
.badge.err{color:${EMBER.hex}}
.pane{width:100%;min-width:0}
.stage{display:flex;justify-content:center;padding:4px 0 8px;overflow:hidden;-webkit-mask-image:radial-gradient(ellipse 75% 85% at 50% 50%,#000 60%,transparent 100%);mask-image:radial-gradient(ellipse 75% 85% at 50% 50%,#000 60%,transparent 100%)}
.garden{margin:0;font-family:inherit;font-size:clamp(6px,1.9vw,13px);line-height:1.32;letter-spacing:0;font-variant-ligatures:none;white-space:pre;min-height:calc(20 * 1.32em);user-select:none}
.garden div{height:1.32em}
.panel{display:flex;flex-direction:column;gap:16px}
.panel[hidden]{display:none}
.panel:focus{outline:none}
.intro{display:flex;flex-direction:column;gap:5px}
h1{margin:0;font-size:17px;font-weight:600;line-height:1.3;color:${TEXT.hex};letter-spacing:-0.01em}
.lead{margin:0;font-size:13px;color:${SECONDARY.hex}}
.choices{display:flex;flex-direction:column;gap:2px;margin:0;padding:0;border:0}
.choice{position:relative;display:block;cursor:pointer}
.sr-only{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0 0 0 0);clip-path:inset(50%);border:0;white-space:nowrap}
.card{display:flex;align-items:flex-start;justify-content:space-between;gap:18px;padding:10px 2px}
.card-title{transition:color 140ms ease}
.choice:hover .card-title,.choice input:checked+.card .card-title{color:${FROND.hex}}
.choice input:focus-visible+.card{outline:2px solid ${FROND.hex};outline-offset:2px;border-radius:4px}
.card-copy{display:flex;flex-direction:column;gap:4px;min-width:0}
.card-title{font-size:13.5px;font-weight:600;color:${TEXT.hex}}
.card-desc{font-size:12.5px;line-height:1.5;color:${SECONDARY.hex}}
.info-wrap{position:relative;display:inline-block;margin-left:8px;vertical-align:1px}
.info{appearance:none;width:16px;height:16px;padding:0;border:1px solid ${DIM.hex};border-radius:50%;background:none;color:${SECONDARY.hex};font:600 10px/14px ui-monospace,monospace;cursor:help}
.info:hover,.info:focus-visible{border-color:${FROND.hex};color:${FROND.hex};outline:none}
.tip{position:absolute;left:-8px;bottom:calc(100% + 8px);z-index:2;width:min(320px,80vw);padding:10px 12px;border-radius:6px;background:${TEXT.hex};color:${BACKGROUND.hex};font-size:12px;font-weight:400;line-height:1.5;opacity:0;visibility:hidden;transform:translateY(3px);transition:opacity 120ms ease,transform 120ms ease,visibility 120ms}
.info:hover+.tip,.info:focus-visible+.tip{opacity:1;visibility:visible;transform:none}
.switch{flex:0 0 auto;position:relative;width:38px;height:22px;margin-top:2px;border-radius:999px;background:${LINE.hex};border:1px solid ${DIM.hex};transition:background-color 140ms ease,border-color 140ms ease}
.knob{position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:${SECONDARY.hex};transition:transform 140ms ease,background-color 140ms ease}
.choice input:checked+.card .switch{background:${FROND.hex};border-color:${FROND.hex}}
.choice input:checked+.card .knob{transform:translateX(16px);background:${BACKGROUND.hex}}
.actions{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px 16px;margin-top:2px}
.btn{appearance:none;border:0;border-radius:7px;padding:10px 20px;font-family:inherit;font-size:13px;font-weight:600;line-height:1.2;color:${BACKGROUND.hex};background:${FROND.hex};cursor:pointer;transition:background-color 120ms ease,transform 80ms ease,opacity 120ms ease}
.btn:hover:not(:disabled){background:${SPROUT.hex}}
.btn:active:not(:disabled){transform:translateY(1px)}
.btn:focus-visible{outline:2px solid ${SPROUT.hex};outline-offset:3px}
.btn:disabled{opacity:0.6;cursor:progress}
.note{margin:0;font-size:12px;color:${DIM.hex}}
.note code,.hint code{color:${FROND.hex};font-family:inherit;font-size:inherit}
.msg-err{margin:0;font-size:12.5px;color:${EMBER.hex}}
.result{display:flex;flex-direction:column;gap:10px}
.result:focus{outline:none}
.result:focus-visible{outline:2px solid ${FROND.hex};outline-offset:2px}
.result-head{display:flex;align-items:baseline;gap:10px}
.mark-ok{color:${FROND.hex};font-size:16px;line-height:1.3;font-weight:700}
.mark-err{color:${EMBER.hex};font-size:16px;line-height:1.3;font-weight:700}
.summary{display:flex;flex-wrap:wrap;gap:8px 18px;font-size:12.5px;color:${SECONDARY.hex}}
.summary-item{display:inline-flex;align-items:center;gap:6px}
.summary-item.on{color:${TEXT.hex}}
.summary-item .dot{color:${DIM.hex}}
.summary-item.on .dot{color:${FROND.hex}}
.hint{margin:0;font-size:12px;color:${DIM.hex}}
@media (prefers-reduced-motion:reduce){.shell{animation:none}.card-title,.switch,.knob,.btn{transition:none}}
@media (max-width:480px){body{padding:20px 12px 28px;align-items:flex-start}.card{gap:12px}.btn{width:100%}}`

export const SCRIPT = `(function(){
var data=JSON.parse(document.getElementById('scene').textContent)
var pal=data.p,rows=data.r,garden=document.getElementById('garden')
var count=data.m[0][1].length,els=[],prev=[]
for(var y=0;y<count;y++){var d=document.createElement('div');garden.appendChild(d);els.push(d);prev.push(-1)}
function drawRow(el,runs){
el.textContent=''
for(var i=0;i<runs.length;i++){
var run=runs[i]
if(run[1]<0)el.appendChild(document.createTextNode(run[0]))
else{var s=document.createElement('span');s.style.color=pal[run[1]];s.textContent=run[0];el.appendChild(s)}
}}
var reduce=window.matchMedia('(prefers-reduced-motion: reduce)')
var track=data.m,idx=0,timer=0
function paint(frame){
var next=frame[1]
for(var y=0;y<els.length;y++){
var ri=next[y]
if(ri===prev[y])continue
prev[y]=ri
drawRow(els[y],rows[ri])
}}
function step(){
clearTimeout(timer)
if(!track||track.length===0)return
paint(track[idx])
if(reduce.matches||track.length<2||document.hidden)return
var ms=track[idx][0]
idx=(idx+1)%track.length
timer=setTimeout(step,ms)
}
function play(next){track=next;idx=0;step()}
function fit(){
garden.style.fontSize=''
var stage=garden.parentElement,avail=stage.clientWidth-24
if(avail>0&&garden.scrollWidth>avail){
var cur=parseFloat(getComputedStyle(garden).fontSize)
garden.style.fontSize=Math.max(5,cur*avail/garden.scrollWidth).toFixed(2)+'px'
}}
if(reduce.addEventListener)reduce.addEventListener('change',step)
document.addEventListener('visibilitychange',function(){if(document.hidden)clearTimeout(timer);else step()})
window.addEventListener('resize',fit)
step()
fit()
var form=document.getElementById('consent-form')
if(!form)return
function setSum(id,name,on){
var el=document.getElementById(id)
el.className=on?'summary-item on':'summary-item'
el.firstChild.textContent=on?'${DONE_MARK}':'○'
el.lastChild.textContent=name+(on?' on':' off')
}
form.addEventListener('submit',async function(e){
e.preventDefault()
var btn=document.getElementById('submit'),err=document.getElementById('err')
var memory=form.elements.memory.checked,traces=form.elements.traces.checked
btn.disabled=true
btn.textContent='Saving…'
err.hidden=true
try{
var res=await fetch('/auth/consent',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({state:form.dataset.state,memory:memory,traces:traces})})
var body=await res.json().catch(function(){return {}})
if(!res.ok)throw new Error(body.error||'Could not finish sign-in. Run fern login in your terminal to try again.')
document.getElementById('step-consent').hidden=true
var done=document.getElementById('step-done')
done.hidden=false
setSum('sum-memory','${CHOICES[0].name}',memory)
setSum('sum-traces','${CHOICES[1].name}',traces)
var top=document.getElementById('top-status')
top.textContent='signed in'
top.className='badge ok'
garden.setAttribute('aria-label','Animated braille garden where a happy green gardener jumps and waves')
if(data.d)play(data.d)
done.focus()
}catch(ex){
err.textContent=ex&&ex.message?ex.message:'Could not reach the local Fern daemon. Run fern login in your terminal to try again.'
err.hidden=false
btn.disabled=false
btn.textContent='Continue'
}})})()`

function summaryItem(id: string, name: string, on: boolean) {
  return `<span id="${id}" class="${on ? 'summary-item on' : 'summary-item'}"><span class="dot" aria-hidden="true">${on ? DONE_MARK : '○'}</span><span>${escapeHtml(name)} ${on ? 'on' : 'off'}</span></span>`
}

function doneSection(choices: Choices, hidden: boolean) {
  return `<section id="step-done" class="panel" ${hidden ? 'hidden ' : ''}tabindex="-1" aria-live="polite">
<div class="result">
<div class="result-head"><span class="mark-ok" aria-hidden="true">${DONE_MARK}</span><h1>You're signed in.</h1></div>
<p class="lead">Return to your terminal. You can close this tab.</p>
<div class="summary">${summaryItem('sum-memory', CHOICES[0].name, choices.memory)}${summaryItem('sum-traces', CHOICES[1].name, choices.traces)}</div>
</div>
<p class="hint">Change either later with <code>fern logout</code>, then <code>fern login</code>.</p>
</section>`
}

function documentShell(opts: {
  title: string
  topLabel: string
  topClass?: 'ok' | 'err'
  gardenLabel: string
  body: string
  scene: SceneData
}) {
  const topCls = opts.topClass ? `badge ${opts.topClass}` : 'badge'
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(opts.title)}</title>
<style>${CSS}</style>
</head>
<body>
<main class="shell">
<header class="top">${WORDMARK}<span id="top-status" class="${topCls}">${escapeHtml(opts.topLabel)}</span></header>
<section class="pane" aria-label="Fern garden">
<div class="stage"><pre id="garden" class="garden" role="img" aria-label="${escapeHtml(opts.gardenLabel)}"></pre></div>
</section>
${opts.body}
</main>
<script id="scene" type="application/json">${safeJson(opts.scene)}</script>
<script>${SCRIPT}</script>
</body>
</html>`
}

export function consentPage(state: string, opts: { seed?: number } = {}) {
  const cards = CHOICES.map(
    ({ purpose, name, about, details }) => `<label class="choice">
<input class="sr-only" type="checkbox" role="switch" name="${purpose}" aria-describedby="${purpose}-desc ${purpose}-tip">
<span class="card">
<span class="card-copy"><span class="card-title">${escapeHtml(name)}<span class="info-wrap"><button type="button" class="info" aria-label="What ${escapeHtml(name)} saves">?</button><span class="tip" role="tooltip" id="${purpose}-tip">${escapeHtml(details)}</span></span></span><span class="card-desc" id="${purpose}-desc">${escapeHtml(about)}</span></span>
<span class="switch" aria-hidden="true"><span class="knob"></span></span>
</span>
</label>`,
  ).join('\n')
  const body = `<section id="step-consent" class="panel">
<div class="intro">
<h1>Let Fern learn how you work</h1>
<p class="lead">With these on, Fern grows with you. It learns what you like and which models get your work right, so it makes fewer mistakes and spends less over time. Both are free and off by default. Leave both off and Fern works just the same.</p>
</div>
<form id="consent-form" data-state="${escapeHtml(state)}" class="panel">
<fieldset class="choices"><legend class="sr-only">Optional data choices</legend>${cards}</fieldset>
<div class="actions">
<button type="submit" class="btn" id="submit">Continue</button>
<p class="note">Change either later with <code>fern logout</code>, then <code>fern login</code>.</p>
</div>
<p id="err" class="msg-err" role="alert" hidden></p>
</form>
</section>
${doneSection({ memory: false, traces: false }, true)}`
  return documentShell({
    title: 'Sign in to Fern',
    topLabel: 'sign in',
    gardenLabel: 'Animated braille garden where a little green gardener tends a fern',
    body,
    scene: packScene(consentShots(opts.seed ?? randomSeed()), doneShots()),
  })
}

let doneScene: SceneData | undefined
let errorScene: SceneData | undefined

export function donePage(choices: Choices = { memory: false, traces: false }) {
  return documentShell({
    title: 'Signed in to Fern',
    topLabel: 'signed in',
    topClass: 'ok',
    gardenLabel: 'Animated braille garden where a happy green gardener jumps and waves',
    body: doneSection(choices, false),
    scene: doneScene ??= packScene(doneShots()),
  })
}

export function errorPage(title: string, body: string) {
  const content = `<section class="panel">
<div class="result is-err" role="alert">
<div class="result-head"><span class="mark-err" aria-hidden="true">${WILT_MARK}</span><h1>${escapeHtml(title)}</h1></div>
<p class="lead">${escapeHtml(body)}</p>
</div>
<p class="hint">Run <code>fern login</code> in your terminal to start a fresh sign-in.</p>
</section>`
  return documentShell({
    title: 'Fern sign-in',
    topLabel: 'sign-in error',
    topClass: 'err',
    gardenLabel: 'Animated braille garden where a green gardener looks worried beside a fern',
    body: content,
    scene: errorScene ??= packScene(errorShots()),
  })
}

export function htmlResponse(html: string, status = 200) {
  return new Response(html, { status, headers: HEADERS })
}
