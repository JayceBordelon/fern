import { Garden } from "./state.js";
import { render } from "./view.js";

const bridge = window.__TAURI__;
const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
let paused = reducedMotion.matches;
let working = [], runs = [], garden = new Garden(), connection = "connecting";
let rosterUnknown=false, standalone=false;
let selectedId = null, showHistory = false, frame = 0, timer, request = 0, generation = 0;

function paint() {
  frame = 0;
  clearTimeout(timer);
  const now = Date.now();
  const {active, history, expiry} = garden.visible(now, working,
    runs.some(r => r.run === garden.run && r.status === "active"));
  const current=connection==="live" ? active : [];
  document.body.classList.toggle("garden-hidden",!standalone && !current.length);
  const selected = connection === "live"
    ? (standalone?[...active, ...history]:current).find(w => w.id === selectedId) ?? null : null;
  if (!selected) selectedId = null;
  render({runs, run: garden.run, connection, active:current,
    history:standalone?history:[], selected, showHistory:standalone && showHistory, paused, rosterUnknown}, actions);
  if (Number.isFinite(expiry)) timer = setTimeout(redraw, Math.max(0, expiry - now));
}

function redraw() {
  if (!frame) frame = requestAnimationFrame(paint);
}

async function follow(run) {
  const token = ++generation;
  working = [];rosterUnknown=false;
  garden = new Garden(run);
  connection = "connecting";
  selectedId = null;
  showHistory = false;
  redraw();
  try {
    await bridge.core.invoke("follow", {run});
  } catch {
    if (generation === token) { connection = "disconnected"; redraw(); }
  }
}

async function refresh(force = false) {
  if(!standalone && !garden.run)return;
  const token = generation;
  const id = ++request;
  const was = connection;
  try {
    const result = await bridge.core.invoke("list_runs");
    if (generation !== token || id !== request) return;
    if(rosterUnknown){rosterUnknown=false;redraw();}
    const list = result.runs || [];
    const next = result.workers || [];
    if (JSON.stringify(working) !== JSON.stringify(next)) { working = next; redraw(); }
    const first = list.find(r => r.status === "active") || list[0];
    const target = garden.run || (standalone && (result.preferred || first?.run));
    if (target && !list.some(r => r.run === target)) {
      list.push({run:target, model:"", harness:"Fern", status:"idle"});
    }
    if (JSON.stringify(runs) !== JSON.stringify(list)) { runs = list; redraw(); }
    if (target && (!garden.run || force)) await follow(target);
    else if (!target && connection !== "live") { connection = "live"; redraw(); }
  } catch {
    if (generation !== token || id !== request || connection !== was) return;
    rosterUnknown=true;
    if (!garden.run) connection = "disconnected";
    redraw();
  }
}

const actions = {
  select(id) { selectedId = id; redraw(); },
  switchRun(id) { if (standalone && runs.some(r => r.run === id)) void follow(id); },
  toggleHistory() { showHistory = !showHistory; selectedId = null; redraw(); },
  togglePause() { paused = !paused; redraw(); },
  retry() { void refresh(true); }
};

// A chat follows only its own run. The standalone viewer can browse other runs.
let initialRun="", ready=false, configured;
const scopeReady=new Promise(resolve=>{configured=resolve;});
document.addEventListener("fern-scope",({detail})=>{
  standalone=detail.gardenOnly;
  initialRun=detail.attach || "";
  configured();
},{once:true});
document.addEventListener("fern-follow",({detail:run})=>{
  if(standalone)return;
  const next=/^r[0-9a-f]{32}$/.test(run)?run:"";
  if(!ready){initialRun=next;return;}
  if(next!==garden.run)void follow(next);
});

async function start() {
  redraw();
  if (!bridge) { connection = "disconnected"; return; }
  await bridge.event.listen("garden-row", ({payload}) => {
    if (garden.apply(payload) && connection === "live") {
      redraw();
      if (payload.event?.kind === "agent_start") void refresh();
    }
  });
  await bridge.event.listen("garden-connection", ({payload}) => {
    if (payload.run !== garden.run) return;
    connection = payload.status;
    if (connection === "connecting") {
      generation++;
      working = [];
      garden = new Garden(payload.run);
      selectedId = null;
    }
    if (connection === "live") void refresh();
    else working = [];
    redraw();
  });
  await scopeReady;
  ready=true;
  if(initialRun)await follow(initialRun);
  await refresh();
  let polling = false;
  setInterval(async () => {
    if (polling) return;
    polling = true;
    try { await refresh(); } finally { polling = false; }
  }, 2000);
}
reducedMotion.addEventListener("change", e => { paused = e.matches; redraw(); });
document.addEventListener("visibilitychange", redraw);
start().catch(() => { connection = "disconnected"; redraw(); });
