// Plays the steps: the picture, the list of the steps and the buttons.
import {before, flows, read, rows} from "./flows.mjs";

const root = document.documentElement, embedded = root.classList.contains("embed");
const $ = s => document.querySelector(s), $$ = (s, from = document) => [...from.querySelectorAll(s)];

const toggle = $("#theme"), light = () => root.dataset.appearance === "light";
const labelTheme = () => {
  toggle.textContent = light() ? "Dark" : "Light";
  toggle.setAttribute("aria-label", "Switch to the " + (light() ? "dark" : "light") + " theme");
};
labelTheme();
toggle.onclick = () => {
  root.dataset.appearance = light() ? "dark" : "light";
  try { localStorage.setItem("starlight-theme", root.dataset.appearance); } catch { /* The choice lasts until the page closes. */ }
  labelTheme();
};

// In milliseconds.
const pace = {
  letter: 14, // each character of printed words
  read: 480, // from the last character until the words leave
  open: 180, // room for a new line in the picture
  ride: 480, // from one line to the next
  next: 380, // from one change to the next
  step: {least: 2200, word: 130}, // a whole step, counted from its start
  beat: {least: 800, most: 1000}, // the rest after its last motion
  calm: {least: 1100, word: 190}, // a whole step with reduced motion
};

const still = matchMedia("(prefers-reduced-motion: reduce)");
const tabs = $$("[role=tab]"), order = tabs.map(tab => tab.id.slice(2)), words = $(".words"), play = $("#play");
const map = $(".map"), lines = Object.fromEntries($$(".line").map(line => [line.dataset.line, line])), letter = $(".letter");
map.style.setProperty("--letter", pace.letter + "ms");
const state = {flow: "overview", step: 0, worker: "claude", by: "orch"};
const chosen = ({on}) => !on || on === state.worker || on === state.by;
const script = () => flows[state.flow === "ask" ? "ask/" + state.worker : state.flow] || [];
const steps = () => script().filter(chosen);

// --- The picture ---

// What stands below a name while nobody speaks there.
function hush(line) {
  const second = line.querySelector(".second");
  second.classList.remove("printed");
  second.textContent = line.dataset.note || line.dataset.usual;
}
function print(line, who, say) {
  const second = line.querySelector(".second"), text = document.createElement("span");
  if (who && who !== line.querySelector(".role").textContent) text.append(Object.assign(document.createElement("b"), {textContent: who}), " ");
  text.append(say);
  second.classList.add("printed");
  second.style.setProperty("--length", text.textContent.length);
  second.replaceChildren(text);
  return text.textContent.length * pace.letter;
}
let cast = {};
function paint(next) {
  cast = next;
  for (const line of $$(".agent")) {
    const {line: id, task} = line.dataset, now = next[id] && read(next[id]);
    line.classList.toggle("open", !!now);
    if (!now) { delete line.dataset.sign; continue; }
    Object.assign(line.dataset, {state: now.state, sign: now.sign, note: now.note || ""});
    line.style.setProperty("--share", now.share);
    line.querySelector(".id").textContent = now.state === "queued" ? task : id;
    line.querySelector(".state").textContent = now.word;
    if (!line.querySelector(".printed")) hush(line);
  }
}
const change = more => paint({...cast, ...more});
const changes = ({first, drop, then = []}) => [first, drop, ...then];
const castAt = step => Object.assign({}, before[state.flow], ...steps().slice(0, step).flatMap(({moves}) => moves).flatMap(changes));

// Every new place takes the next turn. Whatever still moves for an older turn stops where it is.
let turn = 0, settled = true, playing = false;
// The waits are animations of the picture as well, so a step stops and goes on as a whole.
const wait = ms => new Promise(done => { map.animate([], ms).onfinish = done; });
const pause = ms => still.matches ? null : wait(ms);
const run = on => { for (const motion of map.getAnimations({subtree: true})) motion.playbackRate = on ? 1 : 0; };

function clear() {
  run(true);
  for (const line of Object.values(lines)) {
    line.classList.remove("lit", "past", "end");
    hush(line);
  }
  for (const motion of [...map.getAnimations(), ...letter.getAnimations()]) motion.cancel();
}
// From one line to the next. The way runs on the lines that are there anyway, and stays bright.
async function ride(from, to) {
  for (const id of [from, to]) if (id !== "daemon") {
    lines[id].classList.add("lit");
    for (let line = lines[id].previousElementSibling; line; line = line.previousElementSibling) line.classList.add("past");
  }
  if (still.matches) return;
  const box = map.getBoundingClientRect();
  const [[trunk, top], start, end] = ["daemon", from, to].map(id => {
    const tip = lines[id].querySelector(".tip").getBoundingClientRect();
    return [tip.left - box.left, tip.top - box.top];
  });
  const way = (from === "daemon" ? `M${trunk} ${top}` : `M${start}H${trunk}`) + (to === "daemon" ? `V${top}` : `V${end[1]}H${end[0]}`);
  letter.style.offsetPath = `path("${way}")`;
  letter.classList.add("on");
  await letter.animate({offsetDistance: ["0%", "100%"]}, {duration: pace.ride, easing: `steps(${pace.ride / 40})`}).finished.catch(() => {});
  letter.classList.remove("on");
}

// Some words depend on who answers.
const spoken = say => say[state.by] || say;
async function perform({moves}) {
  const mine = turn, old = () => mine !== turn;
  for (const {first, who, say, at, go = at, saved = "persisted", drop = {}, then = []} of moves) {
    const stops = go?.split(" ") || [], last = stops.at(-1);
    if (first) change(first);
    if (say) {
      await pause(print(lines[stops[0]], who, spoken(say)) + pace.read);
      if (old()) return;
    }
    for (const [i, stop] of stops.slice(1).entries()) {
      if (!lines[stop].classList.contains("open")) {
        lines[stop].classList.add("open");
        await pause(pace.open);
        if (old()) return;
      }
      // The daemon delivers a message to each of its receivers.
      await ride(stop === "daemon" ? stops[i] : "daemon", stop);
      if (old()) return;
      if (stop === "daemon") print(lines.daemon, "", saved);
      if (drop[stop]) change({[stop]: drop[stop]});
      if (drop[stop] || stop === last) lines[stop].classList.add("end");
      // The words move on to whoever hears them. A task in the queue and the daemon only keep them.
      if (stop === last && stop !== "daemon" && !drop[stop]) {
        hush(lines[stops[0]]);
        await pause(print(lines[stop], who, spoken(say)));
        if (old()) return;
      }
    }
    for (const more of then) {
      await pause(pace.next);
      if (old()) return;
      change(more);
    }
  }
}

// --- The page around it ---

const sentence = text => /[.?]$/.test(text) ? text : text + ".";

async function render(tell) {
  const mine = ++turn, began = performance.now(), {flow} = state, overview = flow === "overview", list = steps(), all = script();
  state.step = Math.max(0, Math.min(state.step, list.length - 1));
  clear();
  for (const tab of tabs) {
    const on = tab.id === "t-" + flow;
    tab.setAttribute("aria-selected", on);
    tab.tabIndex = on ? 0 : -1;
    $("#" + tab.getAttribute("aria-controls")).classList.toggle("now", on);
  }
  $("#plan").classList.toggle("now", overview);
  const items = overview ? [] : $$(`#p-${flow} .steps li`);
  items.forEach((li, i) => {
    const place = list.indexOf(all[i]), button = li.firstElementChild;
    li.classList.toggle("off", place < 0);
    button.firstElementChild.textContent = place + 1;
    place === state.step ? button.setAttribute("aria-current", "step") : button.removeAttribute("aria-current");
    if (place === state.step && tell) $("#said").textContent = [`Step ${place + 1} of ${list.length}`, ...[...li.lastElementChild.children].map(part => part.textContent), ...all[i].moves.filter(move => move.say).map(move => `${move.who}: ${spoken(move.say)}`)].map(sentence).join(" ");
  });
  if (items.length) items[0].parentNode.style.setProperty("--count", list.length);
  map.style.setProperty("--rows", rows[flow]);
  settled = false;
  controls();
  paint(castAt(state.step));
  if (!overview) await perform(list[state.step]);
  if (mine !== turn) return;
  settled = true;
  if (playing && state.step >= list.length - 1) playing = false;
  controls();
  if (!playing) return;
  const count = $(`#p-${flow} [aria-current] + .body`).textContent.split(/\s+/).length;
  const {step, beat, calm} = pace, spent = performance.now() - began;
  await wait(still.matches ? calm.least + count * calm.word : Math.max(beat.least, step.least - spent, Math.min(beat.most, count * step.word - spent)));
  if (playing) go({step: state.step + 1});
}
function controls() {
  const at = order.indexOf(state.flow), end = settled && state.flow !== "overview" && state.step === steps().length - 1;
  play.dataset.do = playing ? "pause" : end ? "again" : "play";
  play.lastElementChild.textContent = playing ? "Pause" : end ? "Replay" : "Play";
  // They keep the focus at both ends, so a keyboard never loses its place.
  $("#back").setAttribute("aria-disabled", !at);
  $("#next").setAttribute("aria-disabled", at === order.length - 1 && state.step === steps().length - 1);
}

// The address keeps the place, so a step can be linked: #start/4 or #ask/queue/you/2
function remember() {
  const {flow, worker, by, step} = state;
  const place = flow === "overview" ? "" : flow === "ask" ? `${flow}/${worker}/${by}/${step + 1}` : `${flow}/${step + 1}`;
  try { history.replaceState(null, "", place ? "#" + place : location.pathname + location.search); } catch { /* The page works without it. */ }
  if (embedded) parent.postMessage({type: "heldout-diagram-place", place}, location.origin);
}
function recall() {
  const place = location.hash.slice(1).split("/");
  state.flow = order.includes(place[0]) ? place[0] : "overview";
  if (place[0] === "ask") {
    if (["queue", "claude"].includes(place[1])) state.worker = place[1];
    if (["you", "orch"].includes(place[2])) state.by = place[2];
    $(`[name=worker][value=${state.worker}]`).checked = $(`[name=by][value=${state.by}]`).checked = true;
  }
  state.step = Math.max(0, (parseInt(place.at(-1), 10) || 1) - 1);
  playing = false;
}
function go(change) {
  Object.assign(state, change);
  render(true);
  remember();
}
// Back and Next walk through every flow in order.
function walk(by) {
  playing = false;
  const step = state.step + by, at = order.indexOf(state.flow);
  if (step >= 0 && step < steps().length) return go({step});
  if (order[at + by]) go({flow: order[at + by], step: by > 0 ? 0 : 99});
}
function open(flow) {
  playing = flow !== "overview" && !still.matches;
  go({flow, step: 0});
}

$(".tabs").addEventListener("click", e => { const tab = e.target.closest("[role=tab]"); if (tab) open(tab.id.slice(2)); });
$(".tabs").addEventListener("keydown", e => {
  const move = {ArrowRight: 1, ArrowLeft: -1}[e.key];
  if (!move) return;
  e.preventDefault();
  const tab = tabs[(tabs.findIndex(t => t.tabIndex === 0) + move + tabs.length) % tabs.length];
  open(tab.id.slice(2));
  tab.focus();
});
$("#back").onclick = () => walk(-1);
$("#next").onclick = () => walk(1);
// The step stays as it is until Play.
function hold() {
  playing = false;
  run(false);
  controls();
}
play.onclick = () => {
  if (playing) return hold();
  playing = true;
  if (state.flow === "overview") return go({flow: "start", step: 0});
  if (!settled) { run(true); return controls(); }
  go({step: state.step === steps().length - 1 ? 0 : state.step + 1});
};
// The step whose button this is, or -1.
const stepOf = target => {
  const li = target.closest(".steps button")?.parentNode;
  return li ? steps().indexOf(script()[[...li.parentNode.children].indexOf(li)]) : -1;
};
words.addEventListener("click", e => {
  const step = stepOf(e.target);
  if (step < 0) return;
  playing = false;
  go({step});
});
words.addEventListener("keydown", e => {
  const by = {ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1}[e.key], from = stepOf(e.target), step = from + by;
  if (!by || from < 0 || !steps()[step]) return;
  e.preventDefault();
  playing = false;
  go({step});
  $(`#p-${state.flow} [aria-current]`).focus();
});
$(".choices").addEventListener("change", e => { playing = !still.matches; go({[e.target.name]: e.target.value, step: 0}); });
addEventListener("hashchange", () => { recall(); render(true); });
still.addEventListener("change", () => { playing = false; render(false); });
new IntersectionObserver(([entry]) => { if (!entry.isIntersecting && playing) hold(); }).observe(map);

// Embedded in the docs: the docs page owns the theme and the address, and the frame reports its height.
if (embedded) {
  addEventListener("message", e => {
    const msg = e.data || {};
    if (e.source !== parent || e.origin !== location.origin) return;
    if (msg.type === "heldout-diagram-theme") root.dataset.appearance = msg.theme === "light" ? "light" : "dark";
    if (msg.type === "heldout-diagram-place" && msg.place !== location.hash.slice(1)) {
      history.replaceState(history.state, "", msg.place ? "#" + msg.place : location.pathname + location.search);
      recall();
      render(true);
    }
  });
  new ResizeObserver(() => parent.postMessage({type: "heldout-diagram-height", height: Math.ceil(document.body.getBoundingClientRect().height)}, location.origin)).observe(document.body);
  parent.postMessage({type: "heldout-diagram-ready"}, location.origin);
}

recall();
render(false);
