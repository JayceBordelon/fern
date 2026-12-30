// Puts the architecture diagram into the How it works page. The frame is same origin, so the two pages talk through postMessage.
// The page owns the theme and the address. The frame sizes itself to its content and reports each step it takes.
// It runs right below the frame, without defer, so the text that follows does not jump once the frame is there.
(() => {
  const frame = document.querySelector("iframe[data-heldout-diagram]");
  const open = document.querySelector("a[data-heldout-diagram-open]");
  if (!frame || !open) return;

  const SRC = "/docs/architecture/";
  const root = document.documentElement;
  const theme = () => (root.dataset.theme === "light" ? "light" : "dark");
  const place = () => location.hash.slice(1);
  const hashFor = value => (value ? "#" + value : "");

  // The full screen link opens the same step.
  function syncLink() {
    open.href = SRC + hashFor(place());
  }
  function send(msg) {
    frame.contentWindow?.postMessage(msg, location.origin);
  }

  // The frame reaches a little past the text, so its focus outlines are not cut off.
  frame.style.width = "calc(100% + 12px)";
  frame.style.margin = "-6px -6px 0";
  frame.src = SRC + "?embed&theme=" + theme() + hashFor(place());
  syncLink();

  addEventListener("message", e => {
    if (e.source !== frame.contentWindow || e.origin !== location.origin) return;
    const msg = e.data || {};
    if (msg.type === "heldout-diagram-height") frame.style.height = Math.max(0, msg.height) + "px";
    if (msg.type === "heldout-diagram-ready") send({type: "heldout-diagram-theme", theme: theme()});
    if (msg.type === "heldout-diagram-place" && msg.place !== place()) {
      history.replaceState(history.state, "", location.pathname + location.search + hashFor(msg.place));
      syncLink();
    }
  });

  // Back and forward, or a typed address, move the diagram to the same step.
  addEventListener("hashchange", () => {
    syncLink();
    send({type: "heldout-diagram-place", place: place()});
  });

  // Switching the docs theme switches the diagram.
  new MutationObserver(() => send({type: "heldout-diagram-theme", theme: theme()})).observe(root, {attributes: true, attributeFilter: ["data-theme"]});
})();
