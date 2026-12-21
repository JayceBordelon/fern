import { portrait } from "./sprouts.js";
import { idleFern, moon, pauseGlows, sky, tone } from "./art.js";
import { colors, themes } from "./palette.js";

const find = selector => document.querySelector(selector);
const stage = find("#stage"), idle = find("#idle"), past = find("#past");
const runs = find("#runs"), pause = find("#pause"), history = find("#history");
const dialog = find("#details"), backdrop = find("#sky");
const alerts = find("#alerts"), summary = find("#summary");

for (const [name, value] of Object.entries(colors)) {
  document.documentElement.style.setProperty("--" + name, value);
}
moon(find("#moon"));
idleFern(find("#idle canvas"));

function modelLabel(model) {
  if (!model) return "";
  return model.replace(/^(?:agy:)?claude-(\w+)-(\d+)(?:-(\d+))?$/, (_, family, major, minor) =>
    family + " " + major + (minor ? "." + minor : ""))
    .replace(/^gpt-([\d.]+)-(\w+)$/, "$2 $1")
    .replace(/^gemini-\d+-/, "")
    .replace(/^./, c => c.toUpperCase());
}

function estimate(usd) {
  if (usd == null) return "Cost pending";
  if (usd > 0 && usd < .0001) return "Est. <$0.0001";
  return "Est. $" + usd.toFixed(usd >= .1 ? 3 : 4);
}

function setText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}

// Keep focus, open menus and speech announcements intact across stream updates.
function roster(parent, workers, select) {
  const existing = new Map(Array.from(parent.children, node => [node.dataset.id, node]));
  const counts = new Map();
  for (const { name } of workers) counts.set(name, (counts.get(name) || 0) + 1);
  const used=new Set();
  workers.forEach((w, index) => {
    let button = existing.get(w.id);
    if (!button) {
      button = find("#entry").content.firstElementChild.cloneNode(true);
      button.dataset.id = w.id;
      if (parent === stage) button.prepend(find("#habitat").content.cloneNode(true));
    }
    existing.delete(w.id);
    const part = selector => button.querySelector(selector);
    button.onclick = () => select(w.id);
    let theme=w.name;
    if(used.has(theme))theme=Object.keys(themes).find(key=>!used.has(key) && !counts.has(key)) || theme;
    used.add(theme);
    button.dataset.theme=theme;
    button.style.setProperty("--tone", tone(theme));
    button.dataset.status = w.status;
    setText(part("strong"), counts.get(w.name) > 1 ? w.name + " " + w.id : w.name);
    part(".access").hidden = !w.full;
    setText(part(".status"), parent === stage ? "" : w.status);
    setText(part(".task"), w.title);
    setText(part(".step"), w.reason || (w.step !== w.title ? w.step : ""));
    setText(part(".model"), modelLabel(w.model)||"Model pending");
    setText(part(".cost"), estimate(w.cost));
    part(".progress").hidden = !w.progress;
    if (w.progress) {
      const [done, total] = w.progress;
      part(".track").style.setProperty("--fill", done / total * 100 + "%");
      setText(part(".count"), w.progress.join("/"));
    }
    if (parent === stage) {
      part("canvas").dataset.name = w.name;
      setText(part(".speech"), w.until > Date.now() ? w.say : "");
    }
    if (parent.children[index] !== button) parent.insertBefore(button, parent.children[index] || null);
  });
  for (const node of existing.values()) node.remove();
}

function details(worker, select) {
  if (!worker) {
    dialog.close();
    return;
  }
  const current=Array.from(document.querySelectorAll(".worker")).find(button=>button.dataset.id===worker.id);
  dialog.style.setProperty("--tone", tone(current?.dataset.theme||worker.name));
  find("#worker").textContent = worker.name + " " + worker.id;
  find("#details p").textContent = worker.title;
  const fields = [
    ["Status", worker.status], ["Reason", worker.reason], ["Step", worker.step],
    ["Progress", worker.progress?.join("/")], ["Model", worker.model], ["Effort", worker.effort],
    ["Cost", estimate(worker.cost)],
    ["Pricing", worker.cost != null && "Input and output at catalog rates. Cache charges and plan adjustments are excluded."], ["Access", worker.full ? "! Full access" : "Standard"],
    ["Started", worker.started != null && new Date(worker.started).toLocaleString()],
    ["Ended", worker.ended != null && new Date(worker.ended).toLocaleString()],
  ];
  const list = find("#details dl");
  list.replaceChildren();
  for (const [label, value] of fields) {
    if (!value) continue;
    const key = document.createElement("dt"), detail = document.createElement("dd");
    key.textContent = label;
    detail.textContent = value;
    if (label === "Status" && value === "failed" || label === "Access" && worker.full) detail.className = "access";
    list.append(key, detail);
  }
  dialog.oncancel = event => { event.preventDefault(); select(null); };
  find("#close").onclick = () => select(null);
  if (!dialog.open) dialog.showModal();
}

let tick = 0, timer, last = 0;
function animate(now) {
  if (!last) last = now;
  const elapsed = now - last;
  if (elapsed >= 160) {
    tick = (tick + Math.min(elapsed, 200) / 160) % 48;
    last = now;
    draw();
  }
  timer = requestAnimationFrame(animate);
}
function draw() {
  if (!backdrop.clientWidth) return;
  // Only portraits need raster updates. Fireflies have independent compositor timelines.
  sky(backdrop, !document.body.classList.contains("garden-only") || !idle.hidden, 0);
  if (!stage.hidden) {
    for (const canvas of stage.querySelectorAll("canvas")) {
      portrait(canvas,canvas.dataset.name,tick,canvas.closest(".worker").dataset.theme);
    }
  }
}

function layout() {
  const n = stage.childElementCount;
  const {clientHeight: innerHeight, clientWidth: innerWidth} = find("#garden");
  const capacity = Math.max(1, Math.floor((innerHeight - 90) / 146));
  const preferred = n <= 3 ? 1 : n <= 6 ? 2 : 3;
  const columns = Math.max(1, Math.min(Math.floor(innerWidth / 186),
    Math.max(preferred, Math.ceil(n / capacity))));
  stage.style.setProperty("--columns", columns);
  stage.classList.toggle("rows", columns === 1 && n > 1);
  draw();
}

function setPaused(paused) {
  pauseGlows(paused);
  if (paused || stage.hidden) {
    cancelAnimationFrame(timer);
    last = 0;
    timer = null;
  } else if (!timer) {
    timer = requestAnimationFrame(animate);
  }
}

window.addEventListener("resize", layout);
new ResizeObserver(layout).observe(find("#garden"));
document.addEventListener("visibilitychange", () => {
  if (document.hidden) setPaused(true);
});

let previousRuns;
export function render(state, actions) {
  const { active, history: records, connection, showHistory, paused } = state;
  const live = connection === "live";
  const waiting = records.filter(w => w.status === "waiting");
  const failed = records.filter(w => w.status === "failed").length;
  const status = live ? (state.rosterUnknown ? "Rechecking…" : active.length + " working") :
    connection === "disconnected" ? "Disconnected" : "Connecting";
  setText(summary.firstElementChild, status);

  const full = active.filter(w => w.full).length + waiting.filter(w => w.full).length;
  setText(summary.lastElementChild, live && full ? full + " ! full" : "");
  summary.dataset.connection = connection;
  find("#retry").hidden = connection !== "disconnected";
  find("#retry").onclick = actions.retry;
  const standalone=document.body.classList.contains("garden-only");
  if (standalone && previousRuns !== state.runs) {
    previousRuns = state.runs;
    runs.replaceChildren(...state.runs.map(({ run, model, harness, status }) =>
      Object.assign(new Option("Run " + run.slice(-6), run), {title: [modelLabel(model) || harness, run, status].filter(Boolean).join(" · ")})));
  }
  runs.hidden = !standalone || !state.runs.length;
  runs.value = state.run;
  runs.title = runs.selectedOptions[0]?.title || "Choose run";
  if(standalone) document.dispatchEvent(new Event("fern-sync"));
  runs.onchange = () => actions.switchRun(runs.value);
  pause.title = paused ? "Resume motion" : "Pause motion";
  pause.setAttribute("aria-label", pause.title);
  pause.dataset.paused = paused;
  pause.onclick = actions.togglePause;
  history.title = showHistory ? "Back to Garden" : "Run history";
  history.setAttribute("aria-label", history.title);
  history.setAttribute("aria-expanded", showHistory);
  history.onclick = actions.toggleHistory;
  setText(find("#history span"), showHistory ? "Garden" : "History");

  const attention = [];
  if (waiting.length) attention.push(waiting.length + " waiting");
  if (failed) attention.push(failed + " failed");
  alerts.hidden = showHistory || !attention.length;
  setText(alerts, attention.join(" · "));
  alerts.onclick = actions.toggleHistory;
  past.hidden = !showHistory;
  idle.hidden = showHistory || live && active.length > 0;
  stage.hidden = showHistory || !live || !active.length;
  if (showHistory) {
    find("#past p").hidden = !!records.length;
    roster(find("#past div"), records, actions.select);
  }
  roster(stage, stage.hidden ? [] : active, actions.select);
  if (!idle.hidden) {
    setText(find("#idle h2"), live && !state.rosterUnknown ? "No active workers" : status);
    setText(find("#idle p"), connection === "disconnected" ? "Waiting for the Fern daemon" :
      live && !state.run ? "No runs available" : "");
  }
  details(state.selected, actions.select);
  setPaused(paused || document.hidden);
  layout();
}
