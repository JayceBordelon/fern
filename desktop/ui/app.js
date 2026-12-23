// The session's live layer. It follows the run on the daemon and shows its lead and workers.
import { colors } from "./palette.js";
import { Crew, family } from "./crew.js"
import {createLayout} from "./layout.js"
import {createTree} from "./tree.js"
import {createQuestions} from "./questions.js"
import {createViewer} from "./viewer.js"

const bridge = window.__TAURI__;
const $ = id => document.getElementById(id);
for (const [name, value] of Object.entries(colors)) {
  document.documentElement.style.setProperty("--" + name, value);
}

let crew = new Crew(), followed = "", connection = "connecting", generation = 0, liveThrough = -1;
// Whether this run was live before, so that the next time is a reconnect.
let seen = false
let leadState = "idle", frame = 0, initialRoster = true

// A single frame can receive more messages than the details card retains.
let arrivals = []
const rejections = new Map()
document.addEventListener("visibilitychange",() => { if (document.hidden) arrivals = [] })
let replay = true
const invoke = (name,args) => bridge.core.invoke(name,args)
const questions = createQuestions(() => layout.focusChat())
const tree = createTree({
  reply:questions.reply,
  async worktree(author) {
    const groups = await invoke("code_files",{run:followed,author})
    return groups?.find(group => group.author === author)
  },
  changes(agent,title) {
    const detail = {agent,title,run:followed,view:"diff"}
    document.dispatchEvent(new CustomEvent("fern-view",{detail}))
  }
})
const layout = createLayout({createViewer,invoke,tree,reply:questions.reply,clearReply:questions.clear})
const {viewer} = layout
// Turns that agents started, until the roster has the agents' names.
const started = new Map()

function paint() {
  frame = 0;
  for (const turn of started) name(turn)
  if (connection === "live") liveThrough = Math.max(crew.received,crew.sent)
  const view = crew.view(connection,liveThrough)
  view.lead = {state:leadState,model:$("model").value,harness:$("chat-driver").value,
    effort:$("effort").value}
  view.question = view.questions.find(item => item.question.referred)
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
document.addEventListener("fern-show",({detail}) => tree.show(detail))
function redraw() {
  // A background window may not paint until the user returns.
  if (document.hidden) replay = true
  if (!frame) frame = requestAnimationFrame(paint);
}
// A turn that agents started says so beside the model name, and opens the first of them.
function summary(cause) {
  const [{from,kind,status}] = cause
  if (cause.length > 1) return cause.length + " agent messages"
  const ended = {failed:" failed",stopped:" stopped"}[status] || " finished"
  return who(from) + (kind === "question" ? "’s question" : kind === "done" ? ended : "’s note")
}
function who(id) {
  const role = crew.workers.get(id)?.name
  return role && role !== "Agent" ? role : id
}
function name([button,cause]) {
  const [{from}] = cause, agent = crew.workers.get(from)
  button.dataset.family = family(agent?.model)
  button.textContent = summary(cause)
  button.title = "An agent’s message started this turn. Open " + who(from) + "."
  if (agent && connection === "live") started.delete(button)
}
document.addEventListener("fern-cause", ({detail: {line,cause}}) => {
  const agents = cause.filter(({from}) => from !== "fern")
  const button = document.createElement(agents.length ? "button" : "span")
  button.className = "crew-cause"
  line.append(button)
  if (!agents.length) {
    button.textContent = "Fern’s note"
    return
  }
  button.type = "button"
  button.onclick = () => tree.show(agents[0].from)
  started.set(button,agents)
  name([button,agents])
  redraw()
})

async function follow(run) {
  const token = ++generation;
  followed = run;
  arrivals = []
  rejections.clear()
  crew = new Crew(run,{
    onMessage(message) {
      if (connection === "live" && !document.hidden && !$("outline").hidden) arrivals.push(message)
    }
  })
  liveThrough = -1;
  connection = "connecting";
  seen = false
  initialRoster = true
  replay = true
  questions.reset()
  tree.reset(run)
  viewer.reset(run)
  redraw();
  if (!bridge) return;
  try {
    await bridge.core.invoke("follow", {run});
  } catch {
    if (generation === token) { connection = "disconnected"; redraw(); }
  }
}

let initialRun = "", ready = false
document.addEventListener("fern-follow", ({detail: run}) => {
  started.clear()
  const next = /^r[0-9a-f]{32}$/.test(run) ? run : "";
  if (!ready) { initialRun = next; return; }
  if (next !== followed) void follow(next);
});

document.addEventListener("fern-lead", ({detail}) => {
  leadState = detail
  redraw()
})

async function start() {
  redraw();
  if (!bridge) return;
  await bridge.event.listen("live-connection", ({payload}) => {
    if (payload.run !== followed) return;
    connection = payload.status;
    if (connection === "live") {
      initialRoster = false
      replay = true
      if (seen) viewer.refresh()
      seen = true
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
    const {seq, rejected} = payload.msg
    if (rejected?.length && !payload.replay) rejections.set(seq,rejected)
    crew.message(payload.msg,{replay:payload.replay,initialRoster})
    questions.settle(payload.msg)
    redraw();
  });
  ready = true;
  if (initialRun) await follow(initialRun);
}
matchMedia("(prefers-reduced-motion: reduce)").addEventListener?.("change", redraw);
start().catch(() => { connection = "disconnected"; redraw(); });
