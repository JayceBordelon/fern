import {icon} from "./marks.js"
// Keep the select in the form. Only the open picker needs a listbox.
const buttons = new Map();
const list = document.createElement("div");
list.id = list.className = "picker-list";
list.setAttribute("role", "listbox");
let current, active, choices, prefix = "", lastKey = 0, labelId = 0;

function place() {
  if (!current) return;
  const rect = buttons.get(current).getBoundingClientRect();
  if (!rect.width || rect.bottom < 0 || rect.top > innerHeight) return close();
  const below = innerHeight - rect.bottom - 14, above = rect.top - 14;
  list.style.minWidth = Math.min(innerWidth - 16, Math.max(148, rect.width)) + "px";
  list.style.maxHeight = `min(288px, ${Math.max(above, below)}px)`;
  const up = below < list.offsetHeight && above > below;
  list.style.left = Math.max(8, Math.min(rect.left, innerWidth - list.offsetWidth - 8)) + "px";
  list.style.top = (up ? rect.top - list.offsetHeight - 6 : rect.bottom + 6) + "px";
}

function close() {
  if (!current) return;
  const button = buttons.get(current);
  button.setAttribute("aria-expanded", "false");
  button.removeAttribute("aria-activedescendant");
  button.removeAttribute("aria-controls");
  list.remove();
  list.replaceChildren();
  current = active = choices = null;
  prefix = "";
}

function highlight(option, scroll = true) {
  if (!option || option === active || option.matches(":disabled")) return;
  active = option;
  const row = list.children[option.index];
  list.querySelector(".active")?.classList.remove("active");
  row.classList.add("active");
  buttons.get(current).setAttribute("aria-activedescendant", row.id);
  if (scroll) row.scrollIntoView({block: "nearest"});
}

function choose(option) {
  const select = current;
  if (!choices.includes(option) || option.matches(":disabled")) return;
  const changed = select.multiple || !option.selected;
  option.selected = !select.multiple || !option.selected;
  if (!select.multiple) close();
  if (changed) {
    select.dispatchEvent(new Event("input", {bubbles: true}));
    select.dispatchEvent(new Event("change", {bubbles: true}));
  }
}

function render() {
  const options = Array.from(current.options);
  choices = options.filter(o => !o.matches(":disabled") && !o.closest("[hidden]"));
  list.setAttribute("aria-multiselectable", String(current.multiple));
  list.replaceChildren(...options.map(option => {
    const row = document.createElement("div");
    row.id = "picker-option-" + option.index;
    row.className = "picker-option";
    row.setAttribute("role", "option");
    row.setAttribute("aria-selected", String(option.selected));
    row.setAttribute("aria-disabled", String(option.matches(":disabled")));
    row.hidden = !!option.closest("[hidden]");
    row.textContent = [option.label, option.dataset?.hint].filter(Boolean).join(" · ");
    row.title = option.title || row.textContent;
    row.onpointermove = () => highlight(option, false);
    row.onclick = () => choose(option);
    return row;
  }));
  const previous = active?.value;
  active = null;
  buttons.get(current).removeAttribute("aria-activedescendant");
  place();
  if (current) highlight(choices.find(o => o.value === previous) || choices.find(o => o.selected) || choices[0]);
}

function open(select) {
  close();
  const button = buttons.get(select);
  button.focus({preventScroll: true});
  current = select;
  button.setAttribute("aria-expanded", "true");
  button.setAttribute("aria-controls", list.id);
  list.setAttribute("aria-label", button.getAttribute("aria-label"));
  if (button.hasAttribute("aria-labelledby")) list.setAttribute("aria-labelledby", button.getAttribute("aria-labelledby"));
  else list.removeAttribute("aria-labelledby");
  // A modal makes everything outside its subtree inert.
  (select.closest("dialog") || document.body).append(list);
  render();
}

function keydown(event, select) {
  const {key, altKey, ctrlKey, metaKey, isComposing} = event;
  if (ctrlKey || metaKey || isComposing) return;
  const expanded = current === select;
  if (key === "Tab") {
    if (expanded && !select.multiple && active) choose(active);
    close();
    return;
  }
  const typing = key.length === 1 && !altKey && key !== " ";
  const step = {ArrowDown: 1, ArrowUp: -1, PageDown: 10, PageUp: -10}[key];
  if (!typing && !step && !["Enter", " ", "Home", "End", "Escape"].includes(key)) return;
  if (!expanded && key === "Escape") return;
  event.preventDefault();
  event.stopPropagation();
  if (key === "Escape" || altKey && key === "ArrowUp") return close();
  if (!expanded) open(select);
  if (!current) return;
  if (key === "Enter" || key === " ") {
    if (expanded && !event.repeat) choose(active);
  } else if (key === "Home" || key === "End") {
    highlight(key === "Home" ? choices[0] : choices.at(-1));
  } else if (step && expanded && !altKey) {
    highlight(choices[Math.max(0, Math.min(choices.length - 1, choices.indexOf(active) + step))]);
  } else if (typing) {
    const now = Date.now();
    prefix = (now - lastKey < 600 ? prefix : "") + key.toLowerCase();
    lastKey = now;
    if ([...prefix].every(c => c === prefix[0])) prefix = prefix[0];
    const start = choices.indexOf(active) + (prefix.length === 1 ? 1 : 0);
    highlight([...choices.slice(start), ...choices.slice(0, start)]
      .find(o => o.label.toLowerCase().startsWith(prefix)));
  }
}

function enhance(select) {
  const button = document.createElement("button");
  button.className = "picker";
  button.type = "button";
  button.setAttribute("role", "combobox");
  button.setAttribute("aria-haspopup", "listbox");
  button.setAttribute("aria-expanded", "false");
  button.append(document.createElement("span"),icon("choices"))
  button.onmousedown = event => event.preventDefault();
  button.onclick = () => current === select ? close() : open(select);
  button.onkeydown = event => keydown(event, select);
  button.onblur = close;
  select.classList.add("picker-source");
  buttons.set(select, button);
  return button;
}

function sync(select, rebuild = false) {
  const button = buttons.get(select) || enhance(select);
  if (select.nextElementSibling !== button) select.after(button);
  const label = select.getAttribute("aria-label") || select.title || select.name || "Choose";
  const labelledBy = select.getAttribute("aria-labelledby") || Array.from(select.labels,
    node => node.id ||= "picker-label-" + ++labelId).join(" ");
  if (labelledBy) button.setAttribute("aria-labelledby", labelledBy);
  else button.removeAttribute("aria-labelledby");
  button.setAttribute("aria-label", label);
  button.setAttribute("aria-required", String(select.required));
  if (!select.matches(":invalid")) button.removeAttribute("aria-invalid");
  const value = Array.from(select.selectedOptions, o => o.label).join(", ") || label;
  if (button.firstChild.textContent !== value) button.firstChild.textContent = value;
  button.title = select.title || select.selectedOptions[0]?.title || value;
  button.hidden = select.hidden;
  button.disabled = select.matches(":disabled") || !select.options.length;
  if (select === current) {
    if (button.disabled || button.hidden) close();
    else if (rebuild || Array.from(select.options).some(o =>
      list.children[o.index]?.getAttribute("aria-selected") !== String(o.selected))) render();
  }
}

function refresh() {
  for (const [select, button] of buttons) {
    if (select.isConnected) continue;
    if (current === select) close();
    button.remove();
    buttons.delete(select);
  }
  for (const select of document.querySelectorAll("select")) sync(select);
}

new MutationObserver(records => {
  const changed = new Map();
  let rescan = false;
  for (const {target, addedNodes, removedNodes, attributeName} of records) {
    const node = target.nodeType === Node.TEXT_NODE ? target.parentElement : target;
    const select = node?.closest?.("select");
    if (select) {
      const optionsChanged = node !== select || !attributeName || attributeName === "multiple";
      changed.set(select, optionsChanged || changed.get(select));
    } else if (node?.matches?.("fieldset") ||
        [...addedNodes, ...removedNodes].some(n => n.matches?.("select") || n.querySelector?.("select"))) rescan = true;
  }
  if (rescan) refresh();
  for (const [select, rebuild] of changed) if (select.isConnected) sync(select, rebuild);
}).observe(document.body, {
  subtree: true, childList: true, characterData: true,
  attributeFilter: ["hidden", "disabled", "label", "value", "selected", "title", "aria-label", "aria-labelledby", "multiple", "required"],
});
document.addEventListener("fern-sync", refresh);
document.addEventListener("change", event => {
  if (buttons.has(event.target)) sync(event.target);
}, true);
document.addEventListener("invalid", event => {
  const button = buttons.get(event.target);
  if (!button) return;
  event.preventDefault();
  button.setAttribute("aria-invalid", "true");
  button.focus();
}, true);
document.addEventListener("click", event => buttons.get(event.target)?.focus());
document.addEventListener("reset", () => queueMicrotask(refresh));
document.addEventListener("pointerdown", event => {
  if (current && !list.contains(event.target) && !buttons.get(current).contains(event.target)) close();
}, true);
list.onmousedown = event => event.preventDefault();
window.addEventListener("resize", place);
document.addEventListener("scroll", event => { if (event.target !== list) place(); }, true);
window.addEventListener("blur", close);
refresh();
