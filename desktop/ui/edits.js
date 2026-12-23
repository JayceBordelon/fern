import {createReader, element} from "./diff.js"

// Only the file identities come from the activity. They still have to match
// a Git change in the lead's checkout before any source can be shown.
export function editPaths({icon, target}, args = []) {
  if (!["edit", "write", "fileChange"].includes(icon)) return []
  const names = new Set()
  if (target) names.add(target)
  for (const [label, value] of args) {
    if (!["Added", "Deleted", "Updated", "Moved"].includes(label)) continue
    for (const row of value.split("\n")) {
      for (const path of (label === "Moved" ? row.split(" → ") : [row])) if (path) names.add(path)
    }
  }
  return [...names].map(name => name.replace(/^(?:\.\/)+/, ""))
}

export function bindEdit(row, call) {
  const paths = editPaths(call, row.item.args)
  if (!paths.length && !row.edit) return
  if (!row.edit) {
    row.edit = element("div", "edit-diffs")
    row.node.append(row.edit)
    row.node.ontoggle = () => {
      document.dispatchEvent(new CustomEvent("fern-edit", {detail:{
        mount:row.edit, paths:row.node.open ? row.paths : []
      }}))
    }
  }
  if (JSON.stringify(paths) === JSON.stringify(row.paths)) return
  row.paths = paths
  if (row.node.open) row.node.ontoggle()
}

// Expand-all can expose hundreds of edits. Read only the ones in view.
export function createEdits(invoke) {
  const visible = new Set()
  let run, observer, timer
  document.addEventListener("fern-edit", ({detail:{mount, paths}}) => {
    if (!run) return
    observer ??= new IntersectionObserver(entries => {
      for (const {target, isIntersecting} of entries) {
        if (!target.isConnected) observer.unobserve(target)
        if (!isIntersecting || !target.isConnected) {
          visible.delete(target)
          continue
        }
        visible.add(target)
        if (!target.reader) {
          target.reader = createReader(invoke, selection => {
            document.dispatchEvent(new CustomEvent("fern-view", {detail:{
              run, agent:"lead", path:target.path, ...selection
            }}))
          })
          target.append(target.reader.node)
          target.reader.show({run, author:"lead", path:target.path})
        } else target.reader.refresh(false)
      }
    })
    for (const item of mount.children) {
      observer.unobserve(item)
      visible.delete(item)
      item.reader?.clear()
    }
    mount.replaceChildren()
    for (const path of paths) {
      const item = element("div", "edit-diff")
      item.path = path
      mount.append(item)
      observer.observe(item)
    }
  })
  const pending = new Set()
  return {
    reset(next) {
      run = next
      observer?.disconnect()
      visible.clear()
      pending.clear()
      clearTimeout(timer)
      timer = null
    },
    // Without a path, every edit on screen can have changed.
    change(path) {
      for (const item of visible) {
        if (!path || item.path === path || item.path.endsWith("/" + path)) pending.add(item)
      }
      if (!pending.size || timer) return
      timer = setTimeout(() => {
        for (const item of pending) if (visible.has(item)) item.reader.refresh()
        pending.clear()
        timer = null
      }, 100)
    }
  }
}
