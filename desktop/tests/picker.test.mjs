import assert from "node:assert/strict";
import { test } from "node:test";

// Run the picker against a small DOM with a 390px viewport and a modal near the bottom.
const listeners = {}, selects = [], events = [];
let observe;
function element(tag) {
  return {
    children: [], style: {}, offsetWidth: 180, offsetHeight: 120,
    classList: Object.assign(new Set(), {remove: Set.prototype.delete}),
    append(...nodes) {
      for (const node of nodes) node.parent = this;
      this.children.push(...nodes);
    },
    replaceChildren(...nodes) { this.children = nodes; },
    get firstChild() { return this.children[0]; },
    after(button) { this.nextElementSibling = button; },
    remove() { this.parent?.children.splice(this.parent.children.indexOf(this), 1); this.removed = true; },
    setAttribute(name, value) { this[name] = String(value); },
    getAttribute(name) { return this[name]; },
    hasAttribute(name) { return name in this; },
    removeAttribute(name) { delete this[name]; },
    matches(selector) { return selector === tag || selector === ":disabled" && this.disabled; },
    closest(selector) { return this.matches(selector) ? this : this.parent?.closest(selector); },
    querySelector(selector) { return this.children.find(n => n.classList.has(selector.slice(1))); },
    getBoundingClientRect() { return {left: 260, top: 410, bottom: 440, width: 110}; },
    focus() { document.activeElement = this; },
    scrollIntoView() {},
  };
}

function source(...labels) {
  const select = Object.assign(element("select"), {
    isConnected: true, labels: [], "aria-label": "Model", value: labels[0],
    dispatchEvent(event) {
      events.push([event.type, event.bubbles, this.value]);
      listeners[event.type]?.({target: this});
    },
  });
  select.options = labels.map((label, index) => ({
    ...element("option"), parent: select, label, index, value: label,
    get selected() { return select.value === this.value; },
    set selected(on) { if (on) select.value = this.value; },
  }));
  Object.defineProperty(select, "selectedOptions", {get: () => select.options.filter(o => o.selected)});
  selects.push(select);
  return select;
}

globalThis.Node = {TEXT_NODE: 3};
globalThis.MutationObserver = class {
  constructor(callback) { observe = callback; }
  observe() {}
};
globalThis.innerWidth = 390;
globalThis.innerHeight = 480;
globalThis.window = globalThis.document = {
  body: element("body"), createElement: element, querySelectorAll: () => selects,
  addEventListener(type, listener) { listeners[type] = listener; },
};
const model = source("Luna", "Unavailable", "Astra", "Sol");
model.options[1].disabled = true;
await import("../ui/picker.js");

function press(button, key) {
  const event = new Event("keydown", {cancelable: true});
  button.onkeydown(Object.assign(event, {key}));
  return event.defaultPrevented;
}

test("Arrow keys preview enabled options, Escape cancels and typeahead commits once", () => {
  const button = model.nextElementSibling;
  assert.equal(button.role, "combobox");
  assert.equal(button["aria-label"], "Model");
  assert.equal(button.firstChild.textContent, "Luna");
  assert.ok(press(button, " "));
  const list = document.body.firstChild;
  assert.equal(button["aria-controls"], list.id);
  assert.equal(list.children[0]["aria-selected"], "true");
  press(button, "ArrowDown");
  assert.equal(button["aria-activedescendant"], list.children[2].id);
  press(button, "Escape");
  assert.equal(button["aria-expanded"], "false");
  assert.equal(button["aria-activedescendant"], undefined);
  assert.equal(model.value, "Luna");
  press(button, "s");
  press(button, "Enter");
  assert.equal(model.value, "Sol");
  assert.deepEqual(events, [["input", true, "Sol"], ["change", true, "Sol"]]);
  assert.equal(button.firstChild.textContent, "Sol");
  assert.equal(document.activeElement, button);
  button.onclick();
  assert.equal(press(button, "Tab"), false);
  assert.equal(events.length, 2);
});

test("An inserted modal select stays synced, fits the viewport and cleans up when removed", () => {
  const dialog = element("dialog");
  const select = source("Low", "Medium", "High");
  select.required = true;
  dialog.append(select);
  const update = () => observe([{target: select, addedNodes: [], removedNodes: []}]);
  observe([{target: dialog, addedNodes: [select], removedNodes: []}]);
  const button = select.nextElementSibling;
  assert.equal(button["aria-required"], "true");
  listeners.invalid({target: select, preventDefault() {}});
  assert.equal(button["aria-invalid"], "true");
  assert.equal(document.activeElement, button);
  select.value = "Medium";
  listeners["fern-sync"]();
  assert.equal(button["aria-invalid"], undefined);
  assert.equal(button.firstChild.textContent, "Medium");
  select.options[1].label = "Balanced";
  select.options[0].disabled = true;
  update();
  assert.equal(button.firstChild.textContent, "Balanced");
  button.onclick();
  const list = dialog.children.at(-1);
  assert.equal(list.role, "listbox");
  assert.equal(list.style.left, "202px");
  assert.equal(list.style.top, "284px");
  list.children[0].onclick();
  assert.equal(button["aria-expanded"], "true");
  list.children[2].onpointermove();
  assert.equal(button["aria-activedescendant"], list.children[2].id);
  const hovered = list.children[2];
  listeners["fern-sync"]();
  assert.equal(list.children[2], hovered);
  list.children[2].onclick();
  assert.equal(select.value, "High");
  assert.equal(button["aria-expanded"], "false");
  select.disabled = select.hidden = true;
  update();
  assert.ok(button.disabled && button.hidden);
  select.isConnected = false;
  selects.pop();
  observe([{target: dialog, addedNodes: [], removedNodes: [select]}]);
  assert.ok(button.removed);
});
