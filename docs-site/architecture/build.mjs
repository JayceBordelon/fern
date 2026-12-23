// Builds ../public/architecture/index.html from page.html and flows.mjs. The geometry and the art live here.
// Fern is drawn as one plant. The daemon is the root that everything grows from, so every message passes through it.
import {readFileSync, writeFileSync} from "node:fs";
import {agents, before, flows, plan} from "./flows.mjs";
import {BLADE, GLYPHS, LEAF, MARK, SEED, back, curl, draw, esc, heart, n, pt, same} from "./plant.mjs";

// `code` in copy becomes a code element.
const rich = s => esc(s).replace(/`([^`]+)`/g, "<code>$1</code>");

// --- Two layouts ----------------------------------------------------------------------------

// Where the agents of each flow stand: the x of the wide scene, then the y of the narrow one. A flow with one or
// two of them gives them more room. An agent is drawn where the overview or its first flow has it, and moves from there.
const four = [[334, 182], [428, 248], [522, 314], [616, 380]], two = [[428, 182], [572, 248]], one = [[500, 182]];
const seat = (spots, ...ids) => Object.fromEntries(ids.map((id, i) => [id, spots[i]]));
const stand = {
  overview: seat(four, "w4", "w5", "w6", "w12"), start: seat(one, "w3"), split: seat(four, "w4", "w9", "w10", "w12"),
  ask: seat(two, "w4", "w6"), peer: seat(two, "w4", "w6"),
};
const home = Object.assign({}, ...Object.values(stand).reverse());
const spots = (flow, axis) => Object.entries({...home, ...stand[flow]}).map(([id, spot]) => [id, spot[axis]]);
// The top of every head in the wide scene, so neighbors do not stand in one line.
const tall = {w3: 94, w4: 94, w5: 88, w6: 106, w9: 108, w10: 90, w12: 104};

// `rise` runs from the root to the head and `sow` from the root to the seed. For a child both start at the base of its
// parent. `say` is where a speech bubble points. `cut` is how much shorter the narrow scene gets in a flow that needs
// only two agents.
const wide = flow => {
  const root = 245, shoot = 230, mound = stand.start.w3[0];
  const at = {you: {rise: [pt(28, root), pt(28, 152)], say: [87, 53]}};
  for (const [id, x] of [["orch", 288], ...spots(flow, 0)]) {
    const lead = id === "orch", way = lead ? -1 : 1, y = lead ? 88 : tall[id], head = heart(x, y, way), parent = at[agents[id]?.parent]?.rise[0];
    const base = parent ? [parent, pt(parent.x, shoot), pt(x, shoot)] : [pt(x, root)];
    at[id] = {head, r: lead ? 16 : 15, rise: [...base, ...curl(x, y, way), head], sow: [...base, pt(x, 228)],
      say: [head.x, y - 31], bed: [x, 178, "start"], tag: {x, y: 197, end: "middle"}, name: {x: x + 11 * way, y: y + 34, end: lead ? "end" : "start"},
      leaves: [0, 1, 2].map(i => ({x, y: 204 - i * 18, turn: 0, size: 1.08 - i * .17, way}))};
  }
  return {name: "wide", width: 700, height: 302, side: "up", at, saved: {all: [0, 23, "middle"], you: [0, 23, "start"]},
    window: [14, 58, 146, 94], label: {x: 39, y: 170}, daemon: [[28, 286], [90, 286]], note: {x: mound + 11, y: 206},
    soil: "M0 218Q88 213 175 216T350 216T525 216T700 216", foot: "V288a14 14 0 0 1-14 14H14a14 14 0 0 1-14-14Z", plot: `M${mound - 24} 218q24-13 48 0Z`,
    root: "", base: "M22 245C120 241 200 249 300 245S500 242 680 245",
    hairs: [[64, 14, -5], [128, 10, 3], [206, 13, -4], [378, 11, 5], [474, 14, -5], [566, 11, 4], [656, 13, -4]].map(([x, l, k]) => `M${x} ${root + 5}q${k} ${l / 2} ${k / 2} ${l}`)};
};

const narrow = flow => {
  const root = 20, shoot = 46, left = 226;
  const curl = (x, y) => [pt(x, y + 22), pt(x + 22, y, 22, 0), pt(x + 1, y - 21, 21, 0), pt(x - 17, y - 3, 18, 0), pt(x, y)];
  const at = {you: {rise: [pt(root, 92), pt(root, 66)], say: [left, 34]}};
  for (const [id, y] of [["orch", 116], ...spots(flow, 1)]) {
    const parent = at[agents[id]?.parent]?.rise[0], inset = parent ? shoot - root : 0, x = 78 + inset;
    const base = parent ? [parent, pt(shoot, parent.y), pt(shoot, y + 22)] : [pt(root, y + 38), pt(root, y + 22)];
    at[id] = {head: pt(x, y), r: 15, rise: [...base, ...curl(x, y)], sow: [...base, pt(root + 14 + inset, y + 22)],
      say: [left, y], bed: [left, y + 22], tag: {x: root + 25 + inset, y: y + 26, end: "start"}, name: {x: x + 34, y: y - 2, end: "start"},
      leaves: [0, 1, 2].map(i => ({x: x - 37 + i * 11, y: y + 22, turn: i % 2 ? 16 : -16, size: .72 - i * .04, way: -1, flip: i % 2 ? -1 : 1}))};
  }
  return {name: "narrow", width: 358, height: 488, side: "right", at, saved: {all: [12, 4, "start"], you: [12, -8, "start"], split: [46, 4, "start"]}, cut: 132,
    window: [8, 6, 92, 60], label: {x: 112, y: 32}, daemon: [[44, 457], [44, 474]], note: {x: 112, y: stand.start.w3[1] + 29},
    soil: "M0 433Q60 429 120 431T240 431T358 431", foot: "V474a14 14 0 0 1-14 14H14a14 14 0 0 1-14-14Z", plot: "",
    root: `M${root} 92V292`, base: `M${root} 250V452`,
    hairs: ["M20 452q-6 7-7 17", "M20 455q1 8 0 19", "M21 452q6 6 10 16"]};
};
const layouts = [["wide", wide], ["narrow", narrow]];

// One path for each leg of a trip.
function legs({at}, trip) {
  const stops = trip.split(" ");
  let here = null, bed = null;
  return stops.slice(1).map((stop, i) => {
    const from = stops[i], seed = stop.startsWith("bed") && at["w" + stop.slice(3)].sow;
    if (from.startsWith("daemon@")) here = at[from.slice(7)].rise[0];
    if (stop === "daemon") { const fall = back(at[from].rise); here = fall.at(-1); return draw(fall); }
    if (!seed) return draw([here, ...at[stop].rise]);
    // From one seed to the next along whatever they share.
    const shared = bed ? bed.findIndex((p, i) => !seed[i] || !same(p, seed[i])) : 0;
    const path = bed ? [...back(bed.slice(shared)), ...seed.slice(shared)] : [here, ...seed];
    bed = seed;
    return draw(path);
  });
}

// --- The art --------------------------------------------------------------------------------

const text = (cls, {x, y, end = "start"}, s) => `<text class="${cls}" x="${n(x)}" y="${n(y)}"${end === "start" ? "" : ` text-anchor="${end}"`}>${esc(s)}</text>`;
const lower = ({x, y, end}) => ({x, y: y + 15, end});

// The app in small: the agent tree on the left, the chat on the right. The page moves the rows when agents come and go.
const tree = ({window: [x, y, w, h]}) => ({x: x + w * .096, top: y + h * .2, first: y + h * .4, gap: h * .15, reach: w > 100 ? 12 : 7});
function app(layout) {
  const {window: [x, y, w, h], label} = layout, side = Math.round(w * .32), {x: trunk, top, first, gap, reach} = tree(layout);
  const bar = (from, to, at) => `M${n(x + side + 10 + from * (w - side - 20))} ${n(y + h * at)}H${n(x + side + 10 + to * (w - side - 20))}`;
  return `<g class="app" data-node="you"><rect class="frame" x="${x}" y="${y}" width="${w}" height="${h}" rx="11"/>` +
    `<path class="side" d="M${x + side} ${y + .8}V${y + h - .8}H${x + 11}a10.2 10.2 0 0 1-10.2-10.2V${y + 11}a10.2 10.2 0 0 1 10.2-10.2Z"/>` +
    Object.entries(agents).map(([id, {hue, parent}]) => {
      const row = Object.keys(stand.overview).indexOf(id), y = first + Math.max(0, row) * gap;
      return `<g class="mini${row < 0 ? "" : " on"} h-${hue}" data-mini="${id}"${parent ? ` data-inner` : ""}><path d="M${n(trunk)} ${n(top)}V${n(y - 4)}q0 4 4 4"/><circle cx="${n(trunk + reach)}" cy="${n(y)}" r="3.6"/></g>`;
    }).join("") +
    `<circle class="lead" cx="${n(trunk)}" cy="${n(top)}" r="4.6"/>` +
    `<path class="mine" d="${bar(.5, 1, .2)}"/><path class="bars" d="${bar(0, .86, .4)}${bar(0, .6, .52)}"/>` +
    `<rect class="field" x="${n(x + side + 8)}" y="${n(y + h * .72)}" width="${n(w - side - 16)}" height="${n(h * .17)}" rx="${n(h * .085)}"/><path class="caret" d="M${n(x + side + 16)} ${n(y + h * .76)}v${n(h * .09)}"/></g>` +
    text("t", label, "Fern Desktop") + text("s", lower(label), "chat, agents, diffs");
}

// A plant is drawn in three layers, so messages run over the stems and under the heads. It starts as the overview shows it.
function plant({at, side}, id) {
  const {head, r, name, tag, rise, sow, leaves} = at[id], lead = id === "orch", bed = sow.at(-1), [cx, cy] = [n(head.x), n(head.y)];
  const {hue, role, harness, parent} = lead ? {hue: "frond", role: "Orchestrator", harness: "queues, merges"} : agents[id];
  const now = lead ? ["work", 3] : (before.overview[id] || "").split(" "), [label = "", why = ""] = (before.overview["tag" + id.slice(1)] || "").split(/ (.*)/);
  const layer = (body, more = "") => `<g class="plant h-${hue}${{seed: " seeded", work: " up"}[now[0]] || ""}" data-plant="${id}"${more}>${body}</g>`;
  const badge = (cls, inside) => `<g class="badge ${cls}"><circle cx="${n(head.x + 12.6)}" cy="${n(head.y - 12.6)}" r="7.2"/>${inside}</g>`;
  const face = lead ? `<g class="mark" transform="translate(${n(head.x - 28.2 * .39)} ${n(head.y - 31 * .39)}) scale(.39)">${MARK}</g>`
    : text(id.length > 2 ? "id three" : "id", {x: head.x, y: head.y + 4.2, end: "middle"}, id) + badge("ticked", `<path d="M${n(head.x + 9.4)} ${n(head.y - 12.4)}l2.3 2.4 4-4.6"/>`) +
      badge("asked", text("", {x: head.x + 12.6, y: head.y - 8.7, end: "middle"}, "?"));
  return [
    layer(`<path class="stem" pathLength="1" d="${draw(rise.slice(parent && side === "up" ? 1 : 0, -1))}"/>`),
    lead ? "" : layer(`<path class="seed" d="${SEED}" transform="translate(${n(bed.x)} ${n(bed.y)})"/>` +
      `<text class="tag" x="${n(tag.x)}" y="${n(tag.y)}" text-anchor="${tag.end}"><tspan class="b">${label}</tspan><tspan class="why"${side === "up" ? ` x="${n(tag.x)}" dy="14"` : ` dx="5"`}>${why}</tspan></text>`),
    layer(leaves.map(({x, y, turn, size, way, flip = 1}, i) => `<g transform="translate(${n(x)} ${n(y)}) rotate(${turn}) scale(${n(size * way)} ${n(size * flip)})"><path class="leaf${i < now[1] ? " open" : ""}" style="--i:${i}" d="${LEAF}"/></g>`).join("") +
      `<g class="head" style="transform-origin:${cx}px ${cy}px"><circle class="ripple" style="transform-origin:${cx}px ${cy}px" cx="${cx}" cy="${cy}" r="${r}"/><circle class="disc" cx="${cx}" cy="${cy}" r="${r}"/>${face}</g>` +
      `<g class="words">${text("t", name, role)}${text("s", lower(name), harness)}</g>`, ` data-node="${id}"`),
  ];
}

function scene(layout) {
  const {name, width, height, soil, foot, root, base, hairs, daemon, note, at, plot, cut = 0} = layout, main = name === "wide";
  const [stems, seeds, tops] = [0, 1, 2].map(i => ["orch", ...Object.keys(agents)].map(id => plant(layout, id)[i]).join("\n"));
  return `<svg class="scene ${name}" data-scene="${name}" viewBox="0 0 ${width} ${height}" style="--cut:${-cut}px" ${main ? `role="img" aria-labelledby="map-title map-desc"` : `aria-hidden="true"`}>
${main ? `<title id="map-title">Message flow in Fern</title>
<desc id="map-desc">Fern Desktop, the Orchestrator and the agents are connected only to the daemon. It persists each message to SQLite, then delivers it to its recipient. The steps describe each message in words.</desc>
` : ""}${root && `<path class="root" d="${root}"/>`}<g class="base"><path class="soil" d="${soil}${foot}"/><path class="ground" d="${soil}"/><path class="hairs" d="${hairs.join("")}"/><path class="root" d="${base}"/>
${text("t big", {x: daemon[0][0], y: daemon[0][1]}, "Daemon")}${text("s", {x: daemon[1][0], y: daemon[1][1]}, "persists each message to SQLite, then delivers it")}</g>
<path class="stem" d="${draw(at.you.rise)}"/>
${stems}
<g class="plot">${plot ? `<path d="${plot}"/>` : ""}${text("s", note, "own git worktree")}</g>
${seeds}
<g class="trails"></g><g class="saved"><circle r="4.4"/><text></text></g><g class="bead"><circle class="halo" r="11"/><circle r="6"/></g>
${app(layout)}
${tops}
</svg>`;
}

// --- The page -------------------------------------------------------------------------------

const data = {
  before,
  scenes: Object.fromEntries(layouts.map(([name, layout], axis) => {
    const {width, height, side, at, saved, cut = 0} = layout();
    // How far each agent stands from home, on the one axis its scene uses.
    const moved = ([id, spot]) => [id, spot.map((v, i) => i === axis ? v - home[id][i] : 0)];
    return [name, {width, height, side, saved, cut, tree: tree(layout()), stand: Object.fromEntries(Object.entries(stand).map(([flow, ids]) => [flow, Object.fromEntries(Object.entries(ids).map(moved))])),
      say: Object.fromEntries(Object.entries(at).flatMap(([id, spot]) => [[id, spot.say], ...(spot.bed ? [["bed" + id.slice(1), spot.bed]] : [])]))}];
  })),
  flows: Object.fromEntries(Object.entries(flows).map(([flow, steps]) => [flow, steps.map(({on, moves}) => ({on,
    moves: moves.map(move => ({...move, ways: move.go && Object.fromEntries(layouts.map(([name, layout]) => [name, legs(layout(flow.split("/")[0]), move.go)]))}))}))])),
};

const says = {done: "done", work: "in progress", seed: "queued"};
const stages = plan.map(({stage, why, now, tasks}, i) => `<li class="is-${now}" style="--i:${i}"><h3>${stage}</h3><p>${why}</p><ul>` +
  Object.entries(tasks).map(([id, name]) => {
    const [short, parts] = [name].flat();
    return `<li><svg viewBox="0 0 24 24" aria-hidden="true">${GLYPHS[now]}</svg><span><b>${id}</b> ${short}<span class="sr">, ${says[now]}</span>${parts ? `<small>${parts}</small>` : ""}</span></li>`;
  }).join("") + "</ul></li>").join("\n");

const when = {claude: "Claude Code", queue: "Codex or Antigravity", you: "answered by you"};
const list = flow => flows[flow].map(({on, title, tool, text, moves}) => `<li class="h-${moves[0].hue}"${on ? ` data-on="${on}"` : ""}><button type="button"><i class="bud"></i><span class="name"${on ? ` data-when=" (${when[on]})"` : ""}>${rich(title)}</span></button>` +
  `<div class="body"><p class="title">${rich(title)}${tool ? ` <code>${tool}</code>` : ""}</p><p>${rich(text)}</p></div></li>`).join("\n");

let page = readFileSync(new URL("page.html", import.meta.url), "utf8");
const put = (key, value) => { if (!page.includes(`{{${key}}}`)) throw new Error("missing slot " + key); page = page.replace(`{{${key}}}`, () => value); };
put("icon", encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" color="#7BD88F"><g transform="translate(3.8 1)">${MARK}</g></svg>`).replace(/%20/g, " ").replace(/%3D/g, "=").replace(/%2F/g, "/").replace(/%22/g, "'").replace(/%3A/g, ":"));
put("mark", MARK);
put("blade", BLADE);
put("scenes", layouts.map(([, layout]) => scene(layout())).join("\n"));
for (const flow of ["start", "split", "ask", "peer"]) put(flow, list(flow === "ask" ? "ask/claude" : flow));
put("plan", stages);
put("data", JSON.stringify(data).replace(/</g, "\\u003c"));
if (page.includes("{{")) throw new Error("unfilled slot");
// On a phone every cell needs its column name.
page = page.replace(/<table[\s\S]*?<\/table>/g, table => {
  const names = [...table.match(/<thead>[\s\S]*?<\/thead>/)[0].matchAll(/<th>(.*?)<\/th>/g)].map(m => m[1]);
  return table.replace(/<tr><td>.*<\/tr>/g, row => { let i = 0; return row.replace(/<td>/g, () => i ? `<td data-th="${names[i++]}">` : (i++, "<td>")); });
});
writeFileSync(new URL("../public/architecture/index.html", import.meta.url), page);
console.log("public/architecture/index.html", page.length, "bytes");
