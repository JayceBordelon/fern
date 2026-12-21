// Runs on import, so a light window has its theme before the palette lands.
const key = "fern.appearance.v1";
const modes = ["system", "light", "dark"];
const night = matchMedia("(prefers-color-scheme: dark)");
let mode;

function show(choice) {
  mode = modes.includes(choice) ? choice : "system";
  document.documentElement.dataset.appearance = mode !== "system" ? mode : night.matches ? "dark" : "light";
}

let saved;
try { saved = localStorage.getItem(key); } catch { /* Follow the system without storage. */ }
show(saved);
night.addEventListener("change", () => show(mode));

export function initTheme(select) {
  select.value = mode;
  select.addEventListener("change", () => {
    show(select.value);
    try { localStorage.setItem(key, mode); } catch { /* The choice still holds for this window. */ }
  });
  // A picker only notices a new value when told.
  document.dispatchEvent(new Event("fern-sync"));
}
