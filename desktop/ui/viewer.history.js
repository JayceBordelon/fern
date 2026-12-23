import {pictured, rendered} from "./viewer.types.js"

// Persist only navigation data. Neither file contents nor the transient chat
// connection key belong in storage.
const limit = 20
const modes = new Set(["file", "diff", "render"])

export function initialMode({path, view, line}) {
  if (!path || view === "diff") return "diff"
  if (pictured(path)) return "render"
  if (view === "file" || line) return "file"
  return rendered(path) ? "render" : "file"
}

export function affects(item, {agent_id, path}) {
  if (item.mode === "diff") return !item.request.agent || agent_id === item.request.agent
  return agent_id === (item.agent || "lead") && path === item.path
}

function entry({path, agent, view, title, line, endLine, hunk, from}) {
  const request = {path, agent, view, title, line, endLine, hunk}
  return {request, mode:initialMode(request), path, agent, line, endLine, hunk, shown:from === "lead"}
}

export function historyFor(run) {
  const key = "fern.viewer.v1." + run
  const state = {entries:[], index:-1, open:false, wide:false}
  try {
    const saved = run && JSON.parse(localStorage.getItem(key))
    if (Array.isArray(saved?.entries) && saved.entries.length <= limit &&
        saved.entries.every(item => item?.request && modes.has(item.mode) &&
          (item.path == null || typeof item.path === "string")) &&
        Number.isInteger(saved.index) && saved.entries[saved.index]) {
      state.entries = saved.entries
      state.index = saved.index
      state.open = saved.open === true
      state.wide = state.open && saved.wide === true
    }
  } catch { /* The viewer also works with storage disabled. */ }

  return {
    state,
    current: () => state.entries[state.index],
    push(request) {
      state.entries.splice(state.index + 1, Infinity, entry(request))
      if (state.entries.length > limit) state.entries.shift()
      state.index = state.entries.length - 1
    },
    save() {
      if (!run) return
      try { localStorage.setItem(key, JSON.stringify(state)) } catch { /* Keep in memory. */ }
    }
  }
}
