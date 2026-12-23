import assert from "node:assert/strict";
import {test} from "node:test";
import {readFileSync} from "node:fs";
import {fakeDom} from "./fake-dom.mjs";

const read = path => readFileSync(new URL(path, import.meta.url), "utf8");
const palette = JSON.parse(read("../../cli/assets/palette.json"));
const rules = path => [...read(path).replace(/\/\*[^]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)]
  .map(([, selector, body]) => [selector.trim(), Object.fromEntries(body.split(";").filter(line => line.trim())
    .map(line => [line.slice(0, line.indexOf(":")).trim(), line.slice(line.indexOf(":") + 1).trim()]))]);
const themes = rules("../ui/themes.css"), tokens = rules("../ui/markdown.css").filter(([name]) => name.includes(".tok-"));
const light = selector => {
  const [, body] = themes.find(([name]) => name === "[data-appearance=light] " + selector) ?? [];
  assert.ok(body, "themes.css has no rule for " + selector);
  return body;
};

// app.js writes the palette inline on the root. Both themes have to come from there.
const raw = {...Object.fromEntries(Object.entries(palette.tones).map(([name, {hex}]) => [name, hex])), ...palette.desktop.colors};
const inline = Object.fromEntries(Object.entries(raw).map(([name, hex]) => ["--" + name, hex]));
test("The window installs the palette used for theme contrast checks", async () => {
  fakeDom();
  globalThis.window = {fernPalette: palette};
  globalThis.requestAnimationFrame = () => 1;
  const applied = {};
  document.documentElement.style.setProperty = (name, value) => { applied[name] = value; };
  await import("../ui/app.js");
  assert.deepEqual(applied, inline);
});

const scope = (own, parent) => ({own, parent});
const code = rules("../ui/markdown.css").find(([name]) => name === "body")[1];
const dark = scope({...inline, ...code});
const day = scope({...code, ...light("body")}, scope({...inline, ...themes.find(([name]) => name === ":root[data-appearance=light]")[1]}));

// Resolve a color like a browser. A name belongs to the nearest element that sets it.
function color(source, where, open = []) {
  let at = 0;
  function eat(pattern) {
    pattern.lastIndex = at;
    const match = pattern.exec(source);
    assert.ok(match, `Unsupported color at ${at} of ${source}`);
    at = pattern.lastIndex;
    return match;
  }
  function next() {
    const [, name, hex] = eat(/\s*(?:var\((--[\w-]+)\)|#([\da-f]{6})\b|color-mix\(in srgb,)/iy);
    if (hex) return [0, 2, 4].map(i => parseInt(hex.slice(i, i + 2), 16));
    if (name) {
      let owner = where;
      while (owner && !Object.hasOwn(owner.own, name)) owner = owner.parent;
      assert.ok(owner, name + " is never set");
      assert.ok(!open.some(([key, element]) => key === name && element === owner), name + " depends on itself");
      return color(owner.own[name], owner, [...open, [name, owner]]);
    }
    const first = next(), share = Number(eat(/\s*([\d.]+)%\s*,/y)[1]) / 100, second = next();
    eat(/\s*\)/y);
    return first.map((value, i) => value * share + second[i] * (1 - share));
  }
  const result = next();
  assert.equal(at, source.length, "Unread text in " + source);
  return result;
}
const linear = value => (value /= 255) <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4;
const luminance = rgb => rgb.map(linear).reduce((sum, value, i) => sum + value * [.2126, .7152, .0722][i], 0);
function contrast(a, b) {
  const [low, high] = [luminance(a), luminance(b)].sort((x, y) => x - y);
  return (high + .05) / (low + .05);
}
function lab(rgb) {
  const [r, g, b] = rgb.map(linear);
  const [x, y, z] = [(.4124*r + .3576*g + .1805*b) / .95047, .2126*r + .7152*g + .0722*b, (.0193*r + .1192*g + .9505*b) / 1.08883]
    .map(value => value > .008856 ? Math.cbrt(value) : 7.787 * value + 16 / 116);
  return [116 * y, 500 * (x - y), 200 * (y - z)];
}
const distance = (a, b) => Math.hypot(...lab(a).map((value, i) => value - lab(b)[i]));
const surfaces = ["background", "dusk", "midnight", "sky", "forest", "grove", "hills"];

test("Every text color of a light window is readable on each of its surfaces", () => {
  for (const name of ["title", "text", "detail", "secondary", "frond", "sprout", "mint", "sparkle", "crozier", "cream", "ember", "warning"]) {
    for (const surface of surfaces) {
      const ratio = contrast(color(`var(--${name})`, day), color(`var(--${surface})`, day));
      assert.ok(ratio >= 4.5, `${name} on ${surface} is ${ratio.toFixed(2)}`);
    }
  }
  // Primary and danger buttons print the background color on an accent.
  for (const accent of ["frond", "sprout", "ember", "warning"]) {
    assert.ok(contrast(color("var(--background)", day), color(`var(--${accent})`, day)) >= 4.5, accent);
  }
  assert.ok(contrast(color("var(--title)", day), color("var(--glow)", day)) >= 4.5, "selected text");
});

test("Syntax colors stay readable and tell their kinds apart in both themes", () => {
  const shades = Object.fromEntries(tokens.flatMap(([selector, body]) => {
    // Position or weight would shift text under the reader during a stream.
    assert.deepEqual(Object.keys(body), ["color"], selector);
    return [...selector.matchAll(/\.tok-(\w+)/g)].map(([, kind]) => [kind, body.color]);
  }));
  assert.deepEqual(Object.keys(shades).sort(),
    ["comment", "error", "good", "key", "keyword", "name", "number", "string", "type", "warn"]);
  for (const [theme, where] of [["dark", dark], ["light", day]]) {
    const kinds = {...shades, plain: "var(--title)"};
    const page = color("color-mix(in srgb,var(--background) 62%,var(--grove))", where);
    const values = Object.entries(kinds).map(([kind, source]) => [kind, color(source, where)]);
    // Code also sits on added, removed and marked lines, which the viewer tints.
    const tint = (name, share) => color(`color-mix(in srgb,var(--${name}) ${share}%,var(--background))`, where);
    const pages = {page, added:tint("frond", 9), removed:tint("warning", 9), marked:tint("crozier", 15)};
    for (const [surface, behind] of Object.entries(pages)) {
      for (const [kind, value] of values) assert.ok(contrast(value, behind) >= 4.5, `${theme} ${kind} on ${surface}`);
    }
    const distinct = values.filter(([kind]) => !["good", "warn"].includes(kind));
    for (const [i, [kind, value]] of distinct.entries()) {
      for (const [other, second] of distinct.slice(i + 1)) {
        const gap = distance(value, second);
        assert.ok(gap >= 15, `${theme} ${kind} and ${other} are ${gap.toFixed(1)} apart`);
      }
    }
  }
});

test("Every model family's color stays readable in the live layer, in both themes", () => {
  const live = rules("../ui/tree.css")
  const own = selector => live.find(([name]) => name === selector)?.[1];
  const base = own("[data-family]")
  const paper = light("[data-family]")
  const hues = live.filter(([name]) => /\[data-family=\w+\]$/.test(name)).map(([, body]) => body["--hue"]);
  assert.equal(hues.length, 8);
  for (const hue of hues) {
    for (const [theme, where, body] of [["dark", dark, base], ["light", day, {...base, ...paper}]]) {
      const item = scope({"--hue": hue, ...body}, where);
      const tint = color("var(--tint)", item), mark = color("var(--mark)", item);
      const frond = scope({...own(".flight"),...theme === "light" && own("[data-appearance=light] .flight"),
        ...theme === "light" && hue === "var(--frond)" && own("[data-appearance=light] [data-family=lead].flight")},item)
      for (const ink of ["--fresh","--leaf-ink"]) {
        assert.ok(contrast(color(`var(${ink})`,frond),color("var(--dusk)",where)) >= 3,`${theme} ${hue} ${ink}`)
      }
      // A monogram on its disc, and chips and state pills on the page behind the layer.
      assert.ok(contrast(tint, color("var(--disc)", item)) >= 4.5, `${theme} ${hue} monogram`);
      for (const surface of surfaces) {
        const ground = color(`var(--${surface})`, where);
        assert.ok(contrast(tint, ground) >= 4.5, `${theme} ${hue} text on ${surface}`);
        // Rings, stems and fronds are marks, so they need 3:1.
        assert.ok(contrast(mark, ground) >= 3, `${theme} ${hue} mark on ${surface}`);
      }
    }
  }
  // A question stays readable on its own bar.
  const bar = own("#question").background
  for (const [theme, where] of [["dark", dark], ["light", day]]) {
    for (const text of ["cream", "title"]) {
      assert.ok(contrast(color(`var(--${text})`, where), color(bar, where)) >= 4.5, `${theme} ${text} on the question bar`);
    }
  }
});

test("Themes spell no color of their own and add no motion", () => {
  for (const [selector, body] of themes) {
    for (const [property, value] of Object.entries(body)) {
      assert.doesNotMatch(property, /^(?:transition|animation)/, selector);
      if (/^(?:color-scheme|opacity|filter)$/.test(property)) continue;
      const rest = value.replace(/var\(--[\w-]+\)|color-mix\(in srgb,|\btransparent\b|\b0\b|\b\d+px\b|\d+%/g, "");
      assert.match(rest, /^[\s,)]*$/, `${selector} { ${property}:${value} }`);
    }
  }
});

let copies = 0;
async function open({saved = null, night = false, blocked = false} = {}) {
  const page = {store: new Map(saved === null ? [] : [["fern.appearance.v1", saved]]), events: [], root: {dataset: {}}};
  // Calling a listener directly lets anything it throws fail the test.
  const target = fields => ({...fields, addEventListener(type, listener) { this[type] = listener; }});
  const media = target({matches: night});
  globalThis.matchMedia = query => {
    assert.equal(query, "(prefers-color-scheme: dark)");
    return media;
  };
  globalThis.document = {documentElement: page.root, dispatchEvent: event => page.events.push(event.type)};
  Object.defineProperty(globalThis, "localStorage", {configurable: true, get() {
    if (blocked) throw new Error("Storage is blocked");
    return {getItem: key => page.store.get(key) ?? null, setItem: (key, value) => page.store.set(key, value)};
  }});
  page.turn = night => { media.matches = night; media.change(); };
  page.theme = () => page.root.dataset.appearance;
  page.select = target({value: "system"});
  page.pick = value => { page.select.value = value; page.select.change(); };
  const {initTheme} = await import("../ui/theme.js?copy=" + ++copies);
  page.init = () => initTheme(page.select);
  return page;
}

test("A window starts in its saved theme and only System follows the computer", async () => {
  for (const [saved, inDark, inLight] of [
    ["system", "dark", "light"], ["light", "light", "light"], ["dark", "dark", "dark"],
    [null, "dark", "light"], ["", "dark", "light"], ["<svg>", "dark", "light"], ["constructor", "dark", "light"],
  ]) {
    for (const night of [true, false]) {
      const page = await open({saved, night});
      // The import alone decides, so no other theme shows before the settings load.
      assert.equal(page.theme(), night ? inDark : inLight, `${saved} at launch`);
      page.turn(!night);
      assert.equal(page.theme(), night ? inLight : inDark, `${saved} after a change`);
      page.init();
      assert.equal(page.select.value, ["light", "dark"].includes(saved) ? saved : "system");
      assert.deepEqual(page.events, ["fern-sync"]);
    }
  }
});

test("Choosing a theme applies at once, is saved and holds through system changes", async () => {
  const page = await open({night: true});
  page.init();
  assert.equal(page.store.size, 0);
  page.pick("light");
  assert.equal(page.theme(), "light");
  assert.deepEqual([...page.store], [["fern.appearance.v1", "light"]]);
  page.turn(false);
  page.turn(true);
  assert.equal(page.theme(), "light");
  page.pick("system");
  assert.equal(page.theme(), "dark");
  page.turn(false);
  assert.equal(page.theme(), "light");
  page.pick("sepia");
  assert.deepEqual([...page.store.values()], ["system"]);
});

test("A window that cannot use storage still changes theme", async () => {
  const page = await open({night: true, blocked: true});
  assert.equal(page.theme(), "dark");
  page.init();
  page.pick("light");
  assert.equal(page.theme(), "light");
  assert.equal(page.store.size, 0);
});
