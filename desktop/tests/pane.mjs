// The layout owns column widths. The viewer owns its visibility and expansion.
export function createViewer(mount, {invoke, onState}) {
  let expanded = false

  function update(open, wide = false) {
    mount.hidden = !open
    expanded = open && wide
    onState({open, wide: expanded})
  }

  function open(request) {
    update(true, expanded)
    mount.focus()
  }

  document.addEventListener("fern-view", event => open(event.detail))
  return {
    open,
    toggle: () => mount.hidden ? open() : update(false),
    wide: () => update(true, !expanded),
    close: () => update(false),
    reset: run => update(false),
    file(row, live) {}
  }
}
