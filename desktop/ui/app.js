// The chat's live layer. It follows one run on the daemon, shows its lead and workers, and
// delivers workers' messages to the lead when this chat is that lead.
import { colors } from "./palette.js";
import { Crew, family } from "./crew.js"
import { createInbox } from "./inbox.js";
import {createLayout} from "./layout.js"
import {createTree} from "./tree.js"
import {createQuestions} from "./questions.js"
import {createViewer} from "./viewer.js"

const bridge = window.__TAURI__;
const $ = id => document.getElementById(id);
for (const [name, value] of Object.entries(colors)) {
  document.documentElement.style.setProperty("--" + name, value);
}

// A chat keeps its own receipts even after it drops off the Recent chats list.
const marksKey = "fern.lead.v1";
function loadMark(run) {
  try {
    const row = JSON.parse(localStorage.getItem(marksKey))?.find?.(r => r?.run === run);
    if (!row || row.seq !== null && !Number.isSafeInteger(row.seq)) return null
    const ids = values => Array.isArray(values) ? values.filter(Number.isSafeInteger) : []
    return {seq: row.seq, gaps: ids(row.gaps), answered: ids(row.answered), reported: ids(row.reported),
      lastNote: Number.isFinite(row.lastNote) ? row.lastNote : null};
  } catch { return null; }
}
function saveMark(run, seq, state) {
  try {
    const rows = JSON.parse(localStorage.getItem(marksKey));
    const rest = Array.isArray(rows) ? rows.filter(r => r?.run !== run) : [];
    localStorage.setItem(marksKey, JSON.stringify([{run, seq, ...state}, ...rest]))
  } catch { /* Delivery still works until Fern closes. */ }
}

let crew = new Crew(), followed = "", connection = "connecting", generation = 0, liveThrough = -1;
let own = null, leadState = "idle", frame = 0, poking = 0;
let mailReady = false, initialRoster = true

// A single frame can receive more messages than the details card retains.
let arrivals = []
const rejections = new Map()
document.addEventListener("visibilitychange",() => { if (document.hidden) arrivals = [] })
let replay = true, chatKey
const invoke = (name,args) => bridge.core.invoke(name,args)
const questions = createQuestions(() => layout.focusChat())
const tree = createTree({
  reply:questions.reply,
  async hasWorktree(author) {
    const groups = await invoke("code_files",{run:followed,author})
    return groups?.some(group => group.author === author && group.files)
  },
  changes(agent,title) {
    const detail = {agent,title,run:followed,key:chatKey,view:"diff"}
    document.dispatchEvent(new CustomEvent("fern-view",{detail}))
  }
})
const layout = createLayout({createViewer,invoke,tree,reply:questions.reply,clearReply:questions.clear})
const {viewer} = layout
const inbox = createInbox({deliver, describe: id => crew.describe(id), store: saveMark});

// The mailbox contains questions. Only the roster also contains their answers.
function syncInbox() {
  inbox.connected(!!own && own === followed && mailReady && connection === "live")
}

function paint() {
  frame = 0;
  if (connection === "live") liveThrough = Math.max(crew.received,crew.sent)
  const view = crew.view(connection,liveThrough)
  view.lead = {state:leadState,model:$("model").value,harness:$("chat-driver").value,
    effort:$("effort").value,own:!!own && own === followed}
  view.question = view.questions.find(item => view.lead.own && item.question.referred)
  view.replay = replay || connection !== "live"
  view.arrivals = arrivals
  view.rejections = rejections
  arrivals = []
  const row = tree.render(view)
  rejections.clear()
  questions.update(view.question,row)
  replay = false
}
document.addEventListener("fern-sync",redraw)
function redraw() {
  // A background window may not paint until the user returns.
  if (document.hidden) replay = true
  if (!frame) frame = requestAnimationFrame(paint);
}
// Let the chat finish handling its own event before asking it to take another message.
function later() {
  clearTimeout(poking);
  if (!own || own !== followed) return;
  poking = setTimeout(() => inbox.poke(), 0);
}

// A short name for what wakes the lead, for the follow-up list and the turn it starts.
function summary(batch) {
  const real = batch.filter(m => !m.local), first = real[0];
  if (!first) return "A note from Fern";
  const w = crew.workers.get(first.from);
  const name = w && w.name !== "Worker" ? w.name : first.from;
  const ended = {failed: " failed", stopped: " stopped"}[first.status] || " finished";
  if (real.length > 1) return real.length + " worker messages";
  return first.kind === "question" ? name + "’s question" : first.kind === "done" ? name + ended : name + "’s note";
}

function deliver(text, batch) {
  if (!own || own !== followed) return null;
  const detail = {run: own, text, label: "For the orchestrator: " + summary(batch), id: null};
  document.dispatchEvent(new CustomEvent("fern-deliver", {detail}));
  if (!detail.id) return false;
  redraw();
  return detail.id;
}
document.addEventListener("fern-available", later);
document.addEventListener("fern-delivery", ({detail: {id, result}}) => {
  const batch = inbox.finish(id, result);
  const token = generation;
  if (batch && result === "sent") queueMicrotask(() => {
    if (token === generation && own === followed) credit(batch);
  });
  later();
});

// The turn a worker started says so beside the model name. It opens that worker.
function credit(batch) {
  const lines = document.querySelectorAll("#messages .identity-line");
  const target = lines[lines.length - 1];
  const real = batch.filter(m => !m.local), first = real[0];
  if (!target || !first || target.querySelector(".crew-cause")) return;
  const w = crew.workers.get(first.from);
  const name = w && w.name !== "Worker" ? w.name : first.from;
  const button = document.createElement("button");
  button.type = "button";
  button.className = "crew-cause";
  button.dataset.family = family(w?.model);
  button.textContent = summary(batch);
  button.title = "A worker’s message started this turn. Open " + name + ".";
  button.onclick = () => tree.show(first.from)
  target.append(button);
}

function directNote(worker, text, re, seq) {
  const said = text.length > 600 ? text.slice(0, 600) + "…" : text
  inbox.note("The user answered question #" + re + " from " + crew.describe(worker) + " directly in Fern: " + said, seq)
}

async function follow(run) {
  const token = ++generation;
  clearTimeout(poking);
  followed = run;
  arrivals = []
  rejections.clear()
  crew = new Crew(run,{
    onClose:seq => inbox.answered(seq),
    onReopen:(seq,question) => inbox.reopen(seq,question),
    onMessage(message) {
      if (connection === "live" && !document.hidden && !$("outline").hidden) arrivals.push(message)
    }
  })
  liveThrough = -1;
  connection = "connecting";
  mailReady = false
  initialRoster = true
  replay = true
  questions.reset()
  tree.reset(run)
  viewer.reset(run)
  inbox.reset(run && run === own ? run : null, run ? loadMark(run) : null);
  syncInbox()
  redraw();
  if (!bridge) return;
  try {
    await bridge.core.invoke("follow", {run});
  } catch {
    if (generation === token) { connection = "disconnected"; redraw(); }
  }
}

// A chat follows only its own run. `--attach` shows another run until the chat has one.
let initialRun = "", ready = false, configured;
const scopeReady = new Promise(resolve => { configured = resolve; });
document.addEventListener("fern-scope", ({detail}) => {
  initialRun = detail.attach || "";
  configured();
}, {once: true});
document.addEventListener("fern-follow", ({detail: run}) => {
  const next = /^r[0-9a-f]{32}$/.test(run) ? run : "";
  if (!ready) { initialRun = next; return; }
  if (next !== followed) void follow(next);
});

// Every event of this chat, before the chat handles it.
document.addEventListener("fern-chat", ({detail: m}) => {
  if (m.type === "delta" || m.type === "item") return
  switch (m.type) {
    case "ready":
      own = m.run || null
      chatKey = m.key
      leadState = "idle";
      if (own && own === followed && inbox.run !== own) void follow(own);
      else syncInbox()
      break;
    case "sent":
      leadState = "working";
      break;
    case "done": case "error":
      leadState = "idle";
      break;
    case "closed":
      leadState = "idle";
      // The subscription keeps advancing while disconnected. Keep collecting its mail.
      own = null;
      inbox.connected(false);
      break
  }
  // Only these can free the chat to take a message. Streamed text never does.
  if (["ready", "sent", "done", "error", "closed", "steered", "resolved"].includes(m.type)) later();
  redraw();
});

async function start() {
  redraw();
  if (!bridge) return;
  await bridge.event.listen("live-connection", ({payload}) => {
    if (payload.run !== followed) return;
    connection = payload.status;
    syncInbox()
    if (connection === "live") {
      initialRoster = false
      replay = true
      later()
    }
    redraw();
  });
  await bridge.event.listen("live-row", ({payload}) => {
    if (payload.file?.run_id === followed) return viewer.file(payload.file, connection === "live")
    const change = crew.row(payload, {replay: connection !== "live", initialRoster})
    if (!change) return;
    redraw();
  });
  await bridge.event.listen("live-msg", ({payload}) => {
    if (payload.run !== followed) return;
    const {from, kind, by, to, text, re, seq, rejected} = payload.msg
    if (rejected?.length && !payload.replay) rejections.set(seq,rejected)
    if (from === "lead" && kind === "answer" && by === "user" && !rejected?.includes(to)) directNote(to, text, re, seq)
    crew.message(payload.msg,{replay:payload.replay,initialRoster})
    questions.settle(payload.msg)
    redraw();
  });
  await bridge.event.listen("live-mail", ({payload}) => {
    if (payload.run !== followed) return;
    if (payload.status === "live") {
      mailReady = true
      inbox.settle()
      syncInbox()
    } else if (!inbox.add(payload.msg, payload.replay)) return
    if (!payload.replay) later();
    redraw();
  });
  await scopeReady;
  ready = true;
  if (initialRun) await follow(initialRun);
}
matchMedia("(prefers-reduced-motion: reduce)").addEventListener?.("change", redraw);
start().catch(() => { connection = "disconnected"; redraw(); });
