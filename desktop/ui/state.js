// A run has a single ordered event stream. Side-channel milestones and
// speech don't advance its sequence, and speech is deliberately ephemeral.
const titles = {
  implementer: "Coder", "implementer-hard": "Coder", explore: "Explorer",
  "quick-lookup": "Librarian", "long-horizon": "Planner"
};
const text = value => typeof value === "string" ?
  value.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, " ").trim().slice(0, 512) : "";

function roleOf(item, previous) {
  const key = text(item.specialist || item.role).toLowerCase();
  if (!key) return previous;
  return Object.hasOwn(titles, key) ? titles[key] : key[0].toUpperCase() + key.slice(1);
}

export class Garden {
  constructor(run = "") {
    this.run = run;
    this.members = new Map();
    this.after = -1;
  }

  apply(row, now = Date.now()) {
    const [kind, item] = Object.entries(row || {})[0] || [];
    if (!item || item.run_id !== this.run) return false;
    const id = text(item.agent_id);
    if (!id || id === "main") return false;
    if (kind === "event" && Number.isSafeInteger(item.seq)) {
      if (item.seq <= this.after) return false;
      this.after = item.seq;
    }
    const worker = this.members.get(id) ?? {
      id, name: "Worker", title: "", model: "", effort: "", step: "", cost: null,
      progress: null, say: "", until: 0, full: false, status: null,
      started: null, ended: null, changed: 0, reason: "", unpriced: false,
    };
    if (kind === "agent") {
      worker.name = roleOf(item, worker.name);
      for (const field of ["model", "effort", "title"]) {
        if (item[field] != null) worker[field] = text(item[field]);
      }
      if (Object.hasOwn(item, "access")) worker.full = item.access === "full";
      this.members.set(id, worker);
      return true;
    }
    const time = Number.isFinite(item.ts_ms) ? item.ts_ms : now;
    if (kind === "event") {
      switch (item.kind) {
        case "agent_start":
          worker.first ??= time;
          Object.assign(worker, {started: time, ended: null, status: "working", changed: time,
            step: "", reason: "", say: "", until: 0, progress: null});
          break;
        case "agent_end":
          Object.assign(worker, {ended: time, changed: time, say: "", until: 0, reason: "",
            status: item.ok === false || item.ok === 0 ? "failed" : "done"});
          break;
        case "usage": {
          const usd = item.estimated_usd;
          if (!Number.isFinite(usd) || usd < 0) worker.unpriced = true;
          worker.cost = worker.unpriced ? null : (worker.cost ?? 0) + usd;
          break;
        }
        default: return false;
      }
      this.members.set(id, worker);
      return true;
    }
    if (kind === "milestone") {
      if (!this.members.has(id)) return false;
      const {done, total} = item;
      worker.step = text(item.label);
      worker.progress = Number.isSafeInteger(done) && done >= 0 && Number.isSafeInteger(total)
        && total > 0 && done <= total ? [done, total] : null;
      return true;
    }
    if (worker.started === null || worker.ended !== null || time < worker.changed) return false;
    if (kind === "worker_state" && ["waiting","working"].includes(item.state)) {
      worker.status = item.state;
      worker.changed = time;
      worker.reason = item.state === "waiting" ? text(item.reason) : "";
      if (item.state === "waiting") {
        worker.say = "";
        worker.until = 0;
      }
      return true;
    }
    if (kind === "speech" && worker.status === "working" && text(item.text)) {
      const until = Math.min(time, now) + 4000;
      if (until <= now || until < worker.until) return false;
      worker.say = text(item.text);
      worker.until = until;
      return true;
    }
    return false;
  }

  visible(now = Date.now(), working = null, runActive = true) {
    const live = working && new Set(working.filter(w => w.run === this.run).map(w => w.id));
    const active = [], history = [];
    let expiry = Infinity;
    for (const member of this.members.values()) {
      if (member.started === null) continue;
      if (member.until <= now) {
        member.say = "";
        member.until = 0;
      } else expiry = Math.min(expiry, member.until);
      // Only Fern-managed worker IDs are in /status. Native subagents
      // have an event lifecycle and use the active run as their scope.
      if (member.ended === null && live) {
        if (/^w[0-9]+$/.test(member.id) ? !live.has(member.id) : !runActive) continue;
      }
      if (member.status !== "working") history.push(member);
      else active.push(member);
    }
    active.sort((a, b) => a.first - b.first);
    history.sort((a, b) => b.changed - a.changed);
    return {active, history, expiry};
  }
}
