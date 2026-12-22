// Builds ../public/architecture/index.html from page.html. All diagram geometry lives here, on an 800 unit wide canvas.
import {readFileSync, writeFileSync} from "node:fs";

const n = v => String(Math.round(v * 100) / 100);
const pt = ([x, y]) => n(x) + " " + n(y);
const esc = s => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
// `code` in copy becomes a code element.
const rich = s => esc(s).replace(/`([^`]+)`/g, "<code>$1</code>");

// --- Geometry -------------------------------------------------------------------------------

const X = {mail: 88, activity: 212, reply: 316, answer: 556, register: 612, call: 668, usage: 788};
const Y = {row1: 60, row2: 142, deskEnd: 184, top: 292, parts: 354, stem: 416, base: 444, agent: 552, soil: 630};
const workers = [
  {id: "w1", x: 48, letter: "C", name: "Coder", harness: "Claude Code", hue: "opus"},
  {id: "w2", x: 292, letter: "R", name: "Researcher", harness: "Codex", hue: "gpt"},
  {id: "w3", x: 536, letter: "T", name: "Tester", harness: "Antigravity", hue: "gemini"},
];
for (const w of workers) { w.pipe = w.x + 28; w.call = w.x + 164; }
const [w1, w2, w3] = workers;
const bend = [[X.reply, 272], [X.answer, 272]];
const at = {
  code: [88, Y.row1], chat: [252, Y.row1], inbox: [X.mail, Y.row2], live: [252, Y.row2],
  orch: [508, Y.row1], relay: [636, 146],
  bus: [148, Y.parts], ledger: [336, Y.parts], supervisor: [500, Y.parts], tools: [700, Y.parts],
};

// A polyline with true round corners. A point can set its own radius: [x, y, r].
function track(points, r = 16) {
  let d = "M" + pt(points[0]);
  for (let i = 1; i < points.length - 1; i++) {
    const [a, b, c] = [points[i - 1], points[i], points[i + 1]];
    const u = [b[0] - a[0], b[1] - a[1]], v = [c[0] - b[0], c[1] - b[1]];
    const lu = Math.hypot(...u), lv = Math.hypot(...v), cross = u[0] * v[1] - u[1] * v[0];
    if (Math.abs(cross) < 1e-6) { d += "L" + pt(b); continue; }
    const q = Math.min(b[2] ?? r, lu / 2, lv / 2);
    d += "L" + pt([b[0] - u[0] / lu * q, b[1] - u[1] / lu * q]) + "A" + [q, q, 0, 0, cross > 0 ? 1 : 0].map(n).join(" ") + " " +
      pt([b[0] + v[0] / lv * q, b[1] + v[1] / lv * q]);
  }
  return d + "L" + pt(points.at(-1));
}
// Arrowheads are leaves. The tip points the way a message travels.
const turn = {right: 0, down: 90, left: 180, up: -90};
const tips = [], heading = {right: [1, 0], down: [0, 1], left: [-1, 0], up: [0, -1]};
const leaf = (x, y, dir) => (tips.push({x, y, dir, id: "leaf-" + (tips.length + 1)}), `<path class="tip" id="${tips.at(-1).id}" d="M0 0C-2.4-4.3-7.6-5-12-1L-12 1C-7.6 5-2.4 4.3 0 0Z" transform="translate(${n(x)} ${n(y)}) rotate(${turn[dir]})"/>`);
const passes = path => tips.filter(t => path.slice(1).some((b, i) => {
  const a = path[i], [u, v] = heading[t.dir], along = (x, y) => x * u + y * v, off = (x, y) => Math.abs(x * v) + Math.abs(y * u);
  return off(t.x - a[0], t.y - a[1]) < 1 && along(b[0] - a[0], b[1] - a[1]) > 0 && along(t.x - a[0], t.y - a[1]) > 0 && along(b[0] - t.x, b[1] - t.y) > 0;
})).map(t => t.id);

const text = (x, y, cls, s, extra = "") => `<text class="${cls}" x="${n(x)}" y="${n(y)}"${extra}>${esc(s)}</text>`;
function label(x, y, code, words, end = false) {
  const anchor = end ? ' text-anchor="end"' : "";
  return text(x, y, "c", code, anchor) + (words ? text(x, y + 15, "s", words, anchor) : "");
}
function wire(id, kind, ends, paths, extra = "") {
  return `<g class="wire ${kind}" data-ends="${ends}" id="wire-${id}">${[].concat(paths).map(d => `<path class="line" d="${d}"/>`).join("")}${extra}</g>`;
}
function part(id, x, y, w, h, title, sub) {
  return `<g class="node part" data-node="${id}"><rect x="${x}" y="${y}" width="${w}" height="${h}" rx="9"/>` +
    text(x + 12, y + h / 2 - 4, "t", title) + text(x + 12, y + h / 2 + 12, "s", sub) + `</g>`;
}
const mark = "M11.5 21v-8M11.5 17Q2 17 2 8Q11.5 8 11.5 17ZM11.5 13Q11.5 2.5 22 2.5Q22 13 11.5 13Z";

// --- The diagram ----------------------------------------------------------------------------

const boxes = [
  `<g class="node proc" data-node="desktop"><rect x="0" y="0" width="344" height="184" rx="16"/><text x="16" y="23"><tspan class="t big">Fern Desktop</tspan><tspan class="s" dx="8">the app</tspan></text></g>`,
  `<g class="node proc" data-node="orch"><rect x="472" y="0" width="328" height="184" rx="16"/></g>`,
  `<g class="node proc daemon" data-node="daemon"><rect x="0" y="${Y.top}" width="800" height="${Y.base - Y.top}" rx="22"/><text x="270" y="315"><tspan class="t big">Daemon</tspan><tspan class="c" dx="9">fern daemon</tspan><tspan class="s" dx="9">one per computer</tspan></text></g>`,
  ...workers.map(w => `<g class="node proc" data-node="${w.id}"><path d="M${w.x} 608V534a14 14 0 0 1 14-14h188a14 14 0 0 1 14 14v74Z"/></g>`),
  `<g class="node disk" data-node="tree"><path d="M48 608h216v28a12 12 0 0 1-12 12H60a12 12 0 0 1-12-12Z"/>${text(64, 625, "t", "Its own git worktree")}${text(64, 640, "c", "runs/r7/w1")}</g>`,
  `<g class="node disk" data-node="project"><path d="M292 608h460v28a12 12 0 0 1-12 12H304a12 12 0 0 1-12-12Z"/>${text(308, 625, "t", "Your project folder")}${text(308, 640, "s", "shared by the Orchestrator and workers without a worktree")}</g>`,
];

const up = Y.base + 2;
const wires = [
  // Desktop and the Orchestrator.
  wire("chat-orch", "pipe", "chat orch", track([[338, Y.row1], [476, Y.row1]]),
    leaf(330, Y.row1, "left") + leaf(484, Y.row1, "right") + text(408, 44, "c", "spawn, stdio", ' text-anchor="middle"') +
    text(408, 85, "s", "messages in,", ' text-anchor="middle"') + text(408, 100, "s", "replies out", ' text-anchor="middle"')),
  wire("inbox-chat", "inner", "inbox chat", track([[128, 116], [128, 100], [212, 100], [212, 94]], 8), leaf(212, 86, "up")),
  wire("orch-relay", "pipe", "orch relay", track([[508, 84], [508, 114]]), leaf(508, 122, "down") + label(526, 100, "MCP over stdio", "")),
  // Down to the daemon and back up.
  wire("mail", "http", "bus inbox", track([[X.mail, 328], [X.mail, 178]]), leaf(X.mail, 170, "up") + label(X.mail + 14, 234, "GET /stream", "worker mail")),
  wire("activity", "http", "bus live code", track([[X.activity, 328], [X.activity, 178]]), leaf(X.activity, 170, "up") + label(X.activity + 14, 234, "GET /stream", "all activity")),
  wire("reply", "sock", "live supervisor", track([[X.reply, 168], ...bend, [X.answer, 318]]), leaf(X.answer, 326, "down") + label(X.reply + 14, 234, "Unix socket", "your replies")),
  wire("register", "sock", "relay tools", track([[X.register, 168], [X.register, 318]]), leaf(X.register, 326, "down") + label(X.register - 13, 234, "Unix socket", "gets a token", true)),
  wire("call", "http", "relay tools", track([[X.call, 168], [X.call, 318]]), leaf(X.call, 326, "down") + label(X.call + 14, 234, "POST /mcp", "tool calls")),
  wire("usage", "side", "orch daemon", track([[X.usage, 184], [X.usage, 282]]), leaf(X.usage, 290, "down") + label(X.usage - 11, 277, "OTLP usage", "", true)),
  // Between the daemon's own parts.
  wire("tools-supervisor", "inner", "tools supervisor", track([[598, Y.parts], [580, Y.parts]]), leaf(570, Y.parts, "left")),
  wire("supervisor-ledger", "inner", "supervisor ledger", track([[432, Y.parts], [414, Y.parts]]), leaf(404, Y.parts, "left") + leaf(442, Y.parts, "right")),
  wire("ledger-bus", "inner", "ledger bus", track([[258, Y.parts], [240, Y.parts]]), leaf(230, Y.parts, "left")),
  ...workers.map(w => {
    const from = w.pipe < 500 ? w.pipe + 36 : w.pipe - 36;
    return wire("pipe-" + w.id, "pipe", "supervisor " + w.id, track([[from, Y.stem], [w.pipe, Y.stem], [w.pipe, 524]]),
      leaf(w.pipe, 533, "down") + leaf(w.pipe, up, "up") + label(w.pipe + 17, 476, "spawn, stdio", w === w1 ? "prompts, events" : ""));
  }),
  ...workers.map(w => wire("call-" + w.id, "http", w.id + " tools",
    w === w3 ? track([[w.call, 538], [w.call, 380]]) : track([[w.call, 538], [w.call, Y.stem], [w.call + 36, Y.stem]]),
    leaf(w.call, up, "up") + label(w.call + 15, 476, "POST /mcp", w === w1 ? "tool calls" : ""))),
  ...workers.map(w => wire("mcp-" + w.id, "pipe", w.id, track([[w.pipe + 17, Y.agent], [w.x + 114, Y.agent]]),
    leaf(w.x + 122, Y.agent, "right") + text(w.x + 68, 545, "c", "MCP", ' text-anchor="middle"'))),
  wire("git", "side", "supervisor tree", track([[60, Y.stem], [20, Y.stem], [20, Y.soil, 8], [36, Y.soil]]), leaf(45, Y.soil, "right") + label(33, 476, "git", "")),
  wire("usage-w3", "side", "w3 daemon", track([[752, Y.agent], [X.usage, Y.agent], [X.usage, 456]]), leaf(X.usage, up, "up") + label(X.usage - 11, 506, "OTLP", "", true)),
  // The stem. Every worker line joins it, so it is drawn last.
  `<g class="stem" id="stem"><path d="${track([[500, 380], [500, Y.stem], [36, Y.stem]])}"/><path d="M500 384V400a16 16 0 0 0 16 16H746a14 14 0 0 0 14-14a10 10 0 0 0-10-10a7 7 0 0 0-7 7a4.5 4.5 0 0 0 1.32 3.18"/><path d="${track([[700, 380], [700, Y.stem], [660, Y.stem]])}"/><circle cx="744.32" cy="402.18" r="4.3"/></g>`,
];

const nodes = [
  part("code", 16, 36, 144, 48, "Code view", "diffs by author"),
  part("chat", 176, 36, 152, 48, "Chat", "runs the Orchestrator"),
  part("inbox", 16, 116, 144, 52, "Inbox", "holds worker mail"),
  part("live", 176, 116, 152, 52, "Live layer", "shows the team"),
  `<g class="node agent h-frond" data-node="orch"><circle class="disc" cx="508" cy="${Y.row1}" r="22"/><path class="mark" d="${mark}" transform="translate(495.2 48) scale(1.03)"/>${text(542, 57, "t big", "Orchestrator")}${text(542, 74, "s", "Claude Code, Codex or Antigravity")}</g>`,
  `<g class="node part" data-node="relay"><rect x="488" y="124" width="296" height="44" rx="9"/><text x="500" y="142"><tspan class="t">Relay</tspan><tspan class="c" dx="7">fern mcp --run r7</tspan></text>${text(500, 158, "s", "adds the run and its token to each call")}</g>`,
  part("bus", 24, 328, 204, 52, "Bus", "sends it to every open stream"),
  part("ledger", 258, 328, 144, 52, "Ledger", "saves it to SQLite"),
  part("supervisor", 444, 328, 124, 52, "Supervisor", "runs the workers"),
  part("tools", 598, 328, 178, 52, "Tools", "checks and runs each call"),
  ...workers.map(w => `<g class="node agent h-${w.hue}" data-node="${w.id}"><circle class="ring" cx="${w.pipe}" cy="${Y.agent}" r="21"/><circle class="disc" cx="${w.pipe}" cy="${Y.agent}" r="16"/>${text(w.pipe, Y.agent + 4.6, "letter", w.letter, ' text-anchor="middle"')}<g class="badge"><circle cx="${w.pipe + 14}" cy="${Y.agent + 13}" r="8"/>${text(w.pipe + 14, Y.agent + 17, "ask", "?", ' text-anchor="middle"')}</g><text x="${w.x + 14}" y="595"><tspan class="t">${w.id} ${w.name}</tspan><tspan class="s" dx="7">${w.harness}</tspan></text></g>`),
  ...workers.map(w => `<g class="node part" data-node="${w.id}-relay"><rect x="${w.x + 124}" y="538" width="80" height="28" rx="8"/>${text(w.call, 556.5, "t", "Relay", ' text-anchor="middle"')}</g>`),
];

// --- The flows ------------------------------------------------------------------------------

const fromWorker = w => w === w3 ? [[w.pipe, Y.agent], [w.call, Y.agent], [w.call, Y.parts]]
  : [[w.pipe, Y.agent], [w.call, Y.agent], [w.call, Y.stem], [700, Y.stem], [700, Y.parts]];
const toWorker = w => [[500, Y.parts], [500, Y.stem], [w.pipe, Y.stem], [w.pipe, Y.agent]];
const deliver = w => [[336, Y.parts], ...toWorker(w)];
const wake = [[X.mail, Y.row2], [128, Y.row2], [128, 100, 8], [212, 100, 8], [212, Y.row1], [508, Y.row1]];
const toInbox = [[336, Y.parts], [X.mail, Y.parts], [X.mail, Y.row2]];
const toLive = [[336, Y.parts], [X.activity, Y.parts], [X.activity, Y.row2]];
const orchCall = [[508, Y.row1], [508, 146], [X.call, 146], [X.call, Y.parts]];
const back = p => [...p].reverse();
// Beads sit on the outside part of a line, clear of its label.
const high = 206, low = 506;

const startFlow = [
  {title: "The Orchestrator calls `worker_start`", w: "orch-relay", via: "MCP over stdio", hue: "frond", nodes: "orch relay", go: [[[508, Y.row1], [508, 146]]], bead: [508, 96],
    text: "It writes a brief and names the kind of task. Like every call to a Fern tool, it goes to the relay that sits beside the agent."},
  {title: "Its relay passes the call on", w: "call", via: "POST /mcp", hue: "frond", nodes: "relay tools", go: [[[X.call, 146], [X.call, Y.parts]]], bead: [X.call, high],
    text: "The relay adds the run, its token and the project folder, then posts the call to the daemon."},
  {title: "The daemon picks a model", w: "tools-supervisor", via: "inside the daemon", hue: "frond", nodes: "tools supervisor", go: [[[700, Y.parts], [500, Y.parts]]], bead: [583, 336],
    text: "It checks free disk space and your plan limits. Then the router chooses the harness, the model and the effort, unless the Orchestrator named them."},
  {title: "The worker gets its own copy of the code", w: "git", via: "git worktree add", hue: "frond", nodes: "supervisor tree", go: [[[500, Y.parts], [500, Y.stem], [20, Y.stem], [20, Y.soil, 8], [60, Y.soil]]], bead: [20, 540],
    text: "By default, a task that writes code gets a git worktree on a new branch, cut from the Orchestrator’s last commit. In a project without git it gets a plain copy instead. Other tasks work in the project folder."},
  {title: "The worker starts", w: "pipe-w1", via: "process spawn, stdio, stream-json", hue: "frond", nodes: "supervisor w1", go: [toWorker(w1)], bead: [w1.pipe, low],
    text: "The daemon launches the harness in its own process group, with full access by default, and writes the brief to its stdin."},
  {title: "The Orchestrator hears back at once", w: "call orch-relay", via: "the reply to POST /mcp", hue: "frond", nodes: "tools relay orch", go: [back(orchCall)], bead: [X.call, 270],
    text: "The call returns the worker’s name, model, effort, folder and branch. The Orchestrator does not wait for the work, so it can start more workers."},
  {title: "The worker reports as it goes", w: "mcp-w1 call-w1", via: "MCP over stdio, POST /mcp", hue: "opus", kind: "note", nodes: "w1 w1-relay tools", go: [fromWorker(w1)], bead: [w1.call, low],
    text: "It calls `milestones`, `say` and `tell_lead` through its own relay, with a token made for that one process."},
  {title: "You see it in the live layer", w: "activity ledger-bus supervisor-ledger tools-supervisor", via: "GET /stream", hue: "opus", kind: "note", nodes: "tools ledger bus live", go: [[[700, Y.parts], ...toLive.slice(1)]], bead: [X.activity, high],
    text: "Notes are saved in the ledger before they are published. Milestones and the one line status from `say` skip the ledger and are only shown live."},
  {title: "The worker finishes", w: "pipe-w1 supervisor-ledger", via: "stdio, stream-json", hue: "opus", kind: "done", nodes: "w1 supervisor ledger", go: [[...back(toWorker(w1)), [336, Y.parts]]], bead: [w1.pipe, 471],
    text: "Its last reply comes out on stdout. The daemon saves it as a `done` message, with a status of idle, failed or stopped. If Claude Code still has background work, the daemon waits for that first, until 10 minutes pass without output."},
  {title: "The result wakes the Orchestrator", w: "ledger-bus mail inbox-chat chat-orch", via: "GET /stream, stdio", hue: "opus", kind: "done", nodes: "ledger bus inbox chat orch", go: [[...toInbox, ...wake.slice(1)]], bead: [X.mail, high],
    text: "A result skips the 30 second wait. Desktop gets it on the mail stream and hands it to the Orchestrator on stdin, in the middle of a turn if the harness allows that. The Orchestrator is told to check the work itself before it relies on it."},
];

const both = f => [f(w1, "claude"), f(w2, "queue")];
const askFlow = [
  ...both((w, on) => ({on, title: "The worker asks", w: `mcp-${w.id} call-${w.id}`, via: "MCP over stdio, POST /mcp", hue: w.hue, kind: "question", nodes: `${w.id} ${w.id}-relay tools`, go: [fromWorker(w)], bead: [w.call, low], ask: w.id,
    text: "It calls `tell_lead` with the kind set to question. The call goes through its relay to the daemon."})),
  ...both((w, on) => ({on, title: "The question gets a number", w: "tools-supervisor supervisor-ledger", via: "SQLite", hue: w.hue, kind: "question", nodes: "tools supervisor ledger", go: [[[700, Y.parts], [336, Y.parts]]], bead: [423, 336], ask: w.id,
    text: "The daemon saves it in the ledger, here as number 812. The answer will point back to that number."})),
  {on: "claude", title: "The worker keeps its turn open", w: "mcp-w1 call-w1", via: "the reply to POST /mcp", hue: "opus", nodes: "tools w1 w1-relay", go: [back(fromWorker(w1))], bead: [w1.x + 98, Y.agent], ask: "w1",
    text: "The tool returns the number. Fern told the worker to stay available while its turn runs, so an answer can still reach it on stdin. If the turn ends first, the worker keeps waiting, and an answer resumes its session."},
  {on: "queue", title: "The worker ends its turn", w: "mcp-w2 call-w2", via: "the reply to POST /mcp", hue: "gpt", nodes: "tools w2 w2-relay", go: [back(fromWorker(w2))], bead: [w2.x + 98, Y.agent], ask: "w2", gone: "w2",
    text: "Fern does not send Codex and Antigravity workers anything in the middle of a turn. The tool asks the worker to end its turn. Its process then exits, and the daemon keeps the session ID."},
  ...both((w, on) => ({on, title: "Desktop hears about it right away", w: "ledger-bus mail activity", via: "GET /stream, twice", hue: w.hue, kind: "question", nodes: "ledger bus inbox live", go: [toInbox, toLive], bead: [X.mail, high], ask: w.id, gone: on === "queue" ? w.id : "",
    text: "The live layer shows the worker as waiting, with a Reply button. The same question goes to the inbox. A question never waits for the 30 second bundle."})),
  ...both((w, on) => ({on: on + " orch", title: "The Orchestrator reads it", w: "inbox-chat chat-orch", via: "stdio", hue: w.hue, kind: "question", nodes: "inbox chat orch", go: [wake], bead: [442, Y.row1], ask: w.id, gone: on === "queue" ? w.id : "",
    text: "Desktop writes the question to its stdin. Your own queued messages and open approvals go first."})),
  ...both((w, on) => ({on: on + " orch", title: "The Orchestrator answers", w: "orch-relay call tools-supervisor supervisor-ledger", via: "MCP over stdio, POST /mcp", hue: "frond", kind: "answer", nodes: "orch relay tools supervisor ledger", go: [[...orchCall, [336, Y.parts]]], bead: [X.call, high], ask: w.id, gone: on === "queue" ? w.id : "",
    text: "It calls `worker_send` with `re` set to 812. The daemon checks that this worker asked question 812, then saves the answer."})),
  ...both((w, on) => ({on: on + " you", title: "You press Reply", w: "reply supervisor-ledger", via: "Unix socket", hue: "frond", kind: "answer", nodes: "live supervisor ledger", go: [[[X.reply, Y.row2], ...bend, [X.answer, Y.parts], [336, Y.parts]]], bead: [X.reply, high], ask: w.id, gone: on === "queue" ? w.id : "",
    text: "Your answer does not go through the Orchestrator. Desktop sends it over the private Unix socket. The daemon checks the question number, then saves the answer with a mark that it came from you."})),
  {on: "claude", title: "The answer goes in on stdin", w: "pipe-w1 supervisor-ledger", via: "stdio, stream-json", hue: "frond", kind: "answer", nodes: "ledger supervisor w1", go: [deliver(w1)], bead: [w1.pipe, low], ask: "w1",
    text: "The daemon writes it into the running process. For now it only counts as pending."},
  {on: "claude", title: "The echo confirms it", w: "pipe-w1", via: "stdio, stream-json", hue: "opus", kind: "note", nodes: "w1 supervisor", go: [back(toWorker(w1))], bead: [w1.pipe, 471],
    text: "When Claude reads the message, it repeats it on stdout. Only that echo marks the answer as delivered."},
  {on: "queue", title: "A new process resumes the session", w: "pipe-w2 supervisor-ledger", via: "process spawn, stdio", hue: "frond", kind: "answer", nodes: "ledger supervisor w2", go: [deliver(w2)], bead: [w2.pipe, low], ask: "w2",
    text: "The daemon starts the harness again with the saved session ID. The answer is its next prompt."},
  {on: "queue", title: "The first event confirms it", w: "pipe-w2", via: "stdio", hue: "gpt", kind: "note", nodes: "w2 supervisor", go: [back(toWorker(w2))], bead: [w2.pipe, 471],
    text: "Codex reports `thread.started`. Antigravity reports `init`. Either one marks the answer as delivered, and the worker carries on."},
  {on: "you", title: "The Orchestrator gets a note", w: "inbox-chat chat-orch", via: "stdio", hue: "frond", kind: "note", nodes: "inbox chat orch", go: [wake], bead: [442, Y.row1],
    text: "If the question is still in the inbox, Desktop takes it out. Either way it leaves a note there with what you said. Like any note, it can wait up to 30 seconds."},
];

const peerFlow = [
  {title: "One worker writes to another", w: "mcp-w1 call-w1", via: "MCP over stdio, POST /mcp", hue: "opus", kind: "question", nodes: "w1 w1-relay tools", go: [fromWorker(w1)], bead: [w1.call, low], ask: "w1",
    text: "w1 calls `tell_worker` with a question for w2. It can only reach workers in the same run."},
  {title: "The daemon checks the limits", w: "tools-supervisor", via: "inside the daemon", hue: "opus", kind: "question", nodes: "tools supervisor", go: [[[700, Y.parts], [500, Y.parts]]], bead: [583, 336], ask: "w1",
    text: "A worker can send 10 of these a minute, and a run can send 200 in total. A refusal says why."},
  {title: "It saves two messages together", w: "supervisor-ledger", via: "SQLite", hue: "opus", kind: "question", nodes: "supervisor ledger", go: [[[500, Y.parts], [336, Y.parts]]], bead: [423, 336], ask: "w1",
    text: "One is for w2. The other is a copy for the Orchestrator. Both go into the ledger in the same transaction."},
  {title: "You see it in the live layer", w: "ledger-bus activity", via: "GET /stream", hue: "opus", kind: "question", nodes: "ledger bus live", go: [toLive], bead: [X.activity, high], ask: "w1",
    text: "The live layer draws a pulse from w1 to w2, and both of them light up. It does not draw the Orchestrator’s copy, so you see each message once."},
  {title: "w2 reads it on its next turn", w: "pipe-w2 supervisor-ledger", via: "process spawn, stdio", hue: "opus", kind: "question", nodes: "ledger supervisor w2", go: [deliver(w2)], bead: [w2.pipe, low], ask: "w1",
    text: "w2 runs in Codex, so the question waits for the current turn to end. If w2 is idle, the daemon resumes it. A worker in Claude Code would read it during its turn."},
  {title: "The Orchestrator gets the copy", w: "ledger-bus mail inbox-chat chat-orch", via: "GET /stream, stdio", hue: "opus", kind: "note", nodes: "ledger bus inbox chat orch", go: [[...toInbox, ...wake.slice(1)]], bead: [X.mail, high], ask: "w1",
    text: "The copy counts as a note, so it can wait up to 30 seconds and arrive together with others."},
  {title: "w2 answers", w: "mcp-w2 call-w2 tools-supervisor supervisor-ledger", via: "MCP over stdio, POST /mcp", hue: "gpt", kind: "answer", nodes: "w2 w2-relay tools supervisor ledger", go: [[...fromWorker(w2), [336, Y.parts]]], bead: [w2.call, low], ask: "w1",
    text: "It calls `tell_worker` with the kind set to answer and `re` set to the question’s number. The live layer draws this one too, and the Orchestrator gets a copy."},
  {title: "The answer reaches w1", w: "pipe-w1 supervisor-ledger", via: "stdio, stream-json", hue: "gpt", kind: "answer", nodes: "ledger supervisor w1", go: [deliver(w1)], bead: [w1.pipe, low],
    text: "w1 runs in Claude Code and is still in its turn, so the answer goes in on stdin and the echo confirms it."},
  {title: "No answer after 2 minutes?", w: "ledger-bus mail activity inbox-chat chat-orch", via: "GET /stream, stdio", hue: "opus", kind: "question", nodes: "ledger bus inbox chat orch live", go: [[...toInbox, ...wake.slice(1)], toLive], bead: [X.mail, 270], ask: "w1",
    text: "Then the daemon sends the question to the Orchestrator, as a new question from w1. The Orchestrator can answer it with `worker_send`, or you can answer it with Reply."},
];

const flows = {start: startFlow, ask: askFlow, peer: peerFlow};
const routes = Object.entries(flows).map(([flow, steps]) => `<g class="flow" data-flow="${flow}">` + steps.map((s, i) =>
  s.go.map(p => `<path class="route h-${s.hue}" data-step="${flow}-${i}" d="${track(p)}"/>`).join("")).join("") + `</g>`).join("\n");
const beads = Object.entries(flows).map(([flow, steps]) => `<g class="flow" data-flow="${flow}">` + steps.map((s, i) =>
  `<g class="bead h-${s.hue}" data-step="${flow}-${i}" transform="translate(${pt(s.bead)})"><circle r="9.5"/><text y="3.9" text-anchor="middle"></text></g>`).join("") + `</g>`).join("\n");

const svg = `<svg id="diagram" viewBox="-1 -1 802 650" role="img" aria-labelledby="map-title map-desc">
<title id="map-title">The programs in one Fern run and how they talk</title>
<desc id="map-desc">Fern Desktop talks to the Orchestrator over stdio. The Orchestrator’s relay sends tool calls to the daemon over HTTP. The daemon saves each message in SQLite, publishes it to Desktop over HTTP streams, and talks to each worker over stdio. Each worker calls tools through its own relay. The Orchestrator’s relay registers over a private Unix socket, and your own replies to workers use the same socket. Every agent also reports its usage to the daemon. The step lists and tables on this page describe these lines in words.</desc>
${boxes.join("\n")}
${wires.join("\n")}
${routes}
<g id="pulses"></g>
${nodes.join("\n")}
${beads}
</svg>`;

const glyph = kind => kind ? `<i class="k k-${kind}"></i>` : "";
const names = {claude: "Claude Code", queue: "Codex or Antigravity", orch: "the Orchestrator answers", you: "you answer"};
const when = on => on ? ` data-when=" (${on.split(" ").map(k => names[k]).join(", ")})"` : "";
const list = flow => flows[flow].map((s, i) => `<li data-step="${flow}-${i}" class="h-${s.hue}" data-nodes="${s.nodes}" data-wires="${s.w}" data-leaves="${[...new Set(s.go.flatMap(passes))].join(" ")}"${s.on ? ` data-on="${s.on}"` : ""}${s.kind ? ` data-kind="${s.kind}"` : ""}${s.ask ? ` data-ask="${s.ask}"` : ""}${s.gone ? ` data-gone="${s.gone}"` : ""}>
<button type="button"><b class="num"></b><span class="name"${when(s.on)}>${rich(s.title)}</span></button>
<div class="body" data-title="${esc(s.title.replace(/`/g, ""))}"><p>${rich(s.text)}</p><p class="via">${glyph(s.kind)}${esc(s.via)}</p></div></li>`).join("\n");

let page = readFileSync(new URL("page.html", import.meta.url), "utf8");
const put = (key, value) => { if (!page.includes(`{{${key}}}`)) throw new Error("missing slot " + key); page = page.replace(`{{${key}}}`, () => value); };
put("svg", svg);
for (const flow of Object.keys(flows)) put(flow, list(flow));
if (page.includes("{{")) throw new Error("unfilled slot");
writeFileSync(new URL("../public/architecture/index.html", import.meta.url), page);
console.log("public/architecture/index.html", page.length, "bytes");
