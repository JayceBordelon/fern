import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { renderMarkdown } from "../ui/markdown.js";

// Keep strings separate from elements so raw markup cannot pass as a node.
function createElement(localName) {
  return {
    localName, children: [], style: {},
    append(...nodes) {
      for (const node of nodes) if (typeof node !== "string") node.parentNode = this;
      this.children.push(...nodes);
    },
    replaceChildren() {
      for (const child of this.children) if (typeof child !== "string") child.parentNode = null;
      this.children = [];
    },
    get childNodes() { return this.children; },
    get lastChild() { return this.children.at(-1); },
    removeChild(child) {
      assert.equal(child, this.lastChild);
      this.children.pop();
      if (typeof child !== "string") child.parentNode = null;
    },
    set textContent(value) { this.children = [value]; },
    get textContent() { return this.children.map(n => n.textContent ?? n).join(""); },
    get lastElementChild() { return this.children.at(-1); },
    get nextSibling() {
      const siblings = this.parentNode.children;
      return siblings[siblings.indexOf(this) + 1];
    },
    remove() {
      const siblings = this.parentNode.children;
      siblings.splice(siblings.indexOf(this), 1);
      this.parentNode = null;
    },
    setAttribute(name, value) { this[name] = value; },
    focus() { document.activeElement = this; },
    select() { this.selected = true; },
    setSelectionRange(...range) { this.range = range; },
  };
}

globalThis.document = { createElement, body: createElement("body"), dispatchEvent() {} };

function render(text) {
  const root = createElement("div");
  renderMarkdown(root, text);
  return root;
}

function tree(node, details = false) {
  if (typeof node === "string") return node;
  if (node.localName === "code" && node.children.every(child => typeof child === "string")) {
    return ["code", node.textContent];
  }
  const attrs = details ? [node.className, node.title, node.start, node.checked] : [];
  return [node.localName, ...attrs, ...node.children.map(child => tree(child, details))];
}

test("Conversation blocks keep line breaks, emphasis, numbering and literal code", () => {
  const root = render("## Run `a_b`\n\n**Try `*x*`** now\nnext_line\n- *one*\n- _two_\n3. three\n4. four\n> __note__\n> end");
  assert.deepEqual(tree(root), ["div",
    ["h2", "Run ", ["code", "a_b"]],
    ["p", ["strong", "Try ", ["code", "*x*"]], " now", ["br"], "next_line"],
    ["ul", ["li", ["em", "one"]], ["li", ["em", "two"]]],
    ["ol", ["li", "three"], ["li", "four"]],
    ["blockquote", ["strong", "note"], ["br"], "end"],
  ]);
  assert.equal(root.children[3].start, 3);
});

test("HTML, unsafe URLs, images and unfinished markers are inert text", () => {
  const raw = '<img src=x onerror=alert(1)> [go](javascript:alert(1)) ![x](https://example.org) **open `';
  assert.deepEqual(tree(render(raw)), ["div", ["p", raw]]);
  const output = "</code></pre><script>run()</script>\n**literal**\n\\```";
  const root = render("\\```js\n```<svg>\r\n" + output);
  assert.deepEqual(tree(root), ["div", ["p", "\\```js"],
    ["div", ["div", ["span", "<svg>"], ["button", "Copy"]], ["pre", ["code", output]]]]);
});

const tools = "file:///workspace/fern/cli/assets/tools.json#L83-L97";

test("A provider's single line and line range stay distinct in nested lists", () => {
  for(const [href,label] of [
    ["file:///workspace/tools.json#L8-L9","tools.json:8-9"],
    ["/workspace/tools.json:8","tools.json:8"]
  ]) {
    const source="## Check\n\n- **Files**\n  - [tools.json]("+href+")\n\n---\n\n~~~json\n{\"count\":3}\n~~~";
    const root=render("");
    for(let i=1;i<=source.length;i++)renderMarkdown(root,source.slice(0,i));
    assert.deepEqual(tree(root),tree(render(source)));
    assert.deepEqual(tree(root.children[1]),["ul",["li",["strong","Files"],["ul",["li",["button",label]]]]]);
  }
});
const references = "---\n- **Files**\n  3. **[tools.json](" + tools + ") and\n" +
  "     [`main.rs`](cli/src/main.rs#L9)**\n  4. More in [/tmp/a.js](/tmp/a.js:20:4)\n- Done";

test("Dividers and wrapped file references stay inside their nested list items", () => {
  const root = render(references);
  assert.deepEqual(tree(root), ["div", ["hr"], ["ul",
    ["li", ["strong", "Files"], ["ol",
      ["li", ["strong", ["button", "tools.json:83-97"], " and", ["br"], ["button", "main.rs:9"]]],
      ["li", "More in ", ["button", "a.js:20:4"]]]],
    ["li", "Done"]]]);
  const nested = root.lastElementChild.children[0].lastElementChild;
  assert.equal(nested.start, 3);
  assert.equal(nested.children[0].children[0].children[0].title, "/workspace/fern/cli/assets/tools.json:83-97");
  assert.deepEqual(tree(render("***\n* * *\n - - - \n___\nno --- rule")), ["div",
    ["hr"], ["hr"], ["hr"], ["hr"], ["p", "no --- rule"]]);
  assert.deepEqual(tree(render("**" + tools + "**, **see file:///tmp/file.js#L4**")), ["div",
    ["p", ["strong", ["button", "tools.json:83-97"]], ", ", ["strong", "see ", ["button", "file.js:4"]]]]);
});

test("Only a click dispatches the unchanged destination of a reference", t => {
  const dispatch = t.mock.method(document, "dispatchEvent");
  const web = "https://example.org/a_(b)?a=1&b=2#intro";
  const root = render("");
  for (const [text, href, label, title = href] of [
    ["[tools.json](" + tools + ")", tools, "tools.json:83-97", "/workspace/fern/cli/assets/tools.json:83-97"],
    ["[`a.js`](/path%20one/a.js:5:2)", "/path%20one/a.js:5:2", "a.js:5:2", "/path one/a.js:5:2"],
    ["[a.js](</project folder/a.js>)", "/project folder/a.js", "a.js"],
    ["[src/lib.rs](./src/lib.rs#L12-18)", "./src/lib.rs#L12-18", "lib.rs:12-18", "./src/lib.rs:12-18"],
    ["[README](README.md)", "README.md", "README"],
    ["[lib.rs:7](src/lib.rs#L7)", "src/lib.rs#L7", "lib.rs:7", "src/lib.rs:7"],
    ["file:///project/__init__.py#L8.", "file:///project/__init__.py#L8", "__init__.py:8", "/project/__init__.py:8"],
    ["[**Guide**](" + web + ' "Title")', web, "Guide"],
    ["<" + web + ">", web, web],
    ["https://example.org/a_(b).", "https://example.org/a_(b)", "https://example.org/a_(b)"],
    ["https://example.org.", "https://example.org", "https://example.org"],
  ]) {
    renderMarkdown(root, text);
    const button = root.lastElementChild.children[0];
    assert.equal(button.localName, "button", text);
    assert.equal(button.className, "fern-link");
    assert.equal(button.type, "button");
    assert.equal(button.href, undefined);
    assert.equal(button.title, title);
    assert.equal(button.textContent, label);
    assert.equal(dispatch.mock.callCount(), 0);
    button.onclick();
    assert.equal(dispatch.mock.callCount(), 1);
    const [event] = dispatch.mock.calls[0].arguments;
    assert.equal(event.type, "fern-link");
    assert.deepEqual(event.detail, { href });
    dispatch.mock.resetCalls();
  }
});

test("Malformed destinations, unsupported schemes and raw tool output never become actions", () => {
  for (const href of [
    "", "#anchor", "//host/a", "file://remote/foo", "file:////host/a", "file:/tmp/x",
    "javascript:alert(1)", "JAVASCRIPT:1", "javascript%3Aalert(1)", "data:text/html,<svg>",
    "mailto:user@example.org", "http://example.org", "ftp://example.org", "command:run",
    "https://", "https:///a", "https://u:p@example.org", "https://host:99999", "https://bad host",
    "https://host/%0D%0A", "/tmp/%", "./x%00y", "a\\b", "a%5Cb", "x.js#L9-L2", "x.js?query",
  ]) {
    const text = "[go](" + href + ")";
    assert.deepEqual(tree(render(text)), ["div", ["p", text]], text);
  }
  const raw = '![image](file:///x) <img src="https://example.org"> <script>run()</script> [x](file:///open';
  assert.deepEqual(tree(render(raw)), ["div", ["p", raw]]);
  const code = '[run](file:///tmp/x) {"tool":"shell","input":"<b>"}';
  assert.deepEqual(tree(render("`" + code + "`\n~~~json\n" + code + "\n~~~")), ["div",
    ["p", ["code", code]], ["div", ["div", ["span", "json"], ["button", "Copy"]], ["pre", ["code", code]]]]);
});

test("Quoted lists keep checked and unchecked tasks read-only", () => {
  const root = render("> ## Plan ##\n> 2) [x] ~~old~~\n>    - [ ] ***new***\n>    - [X] tested\n> > Note\n\nEnd");
  assert.deepEqual(tree(root), ["div", ["blockquote", ["h2", "Plan"],
    ["ol", ["li", ["input"], ["del", "old"], ["ul",
      ["li", ["input"], ["em", ["strong", "new"]]], ["li", ["input"], "tested"]]]],
    ["blockquote", "Note"]], ["p", "End"]]);
  const item = root.children[0].children[1].children[0];
  const [todo, done] = item.lastElementChild.children;
  for (const entry of [item, todo, done]) {
    const box = entry.children[0];
    assert.equal(entry.className, "task");
    assert.equal(box.type, "checkbox");
    assert.equal(box.checked, entry !== todo);
    assert.equal(box.disabled, true);
  }
});

test("Tables and fences respect the surrounding quote and list", () => {
  const root = render("> - Key | Value\n>   :--: | --:\n>   ``a `| b`` | [src](src/a.js#L2)\n" +
    ">   ```js\n>     **literal**\n>   ```");
  const [scroll, fence] = root.children[0].children[0].children[0].children;
  const table = scroll.lastElementChild;
  assert.deepEqual(tree(table), ["table", ["thead", ["tr", ["th", "Key"], ["th", "Value"]]],
    ["tbody", ["tr", ["td", ["code", "a `| b"]], ["td", ["button", "src:2"]]]]]);
  for (const section of table.children) {
    assert.deepEqual(section.children[0].children.map(cell => cell.className), ["center", "right"]);
  }
  assert.equal(fence.lastElementChild.textContent, "  **literal**");
});

test("Nested emphasis preserves inline code and unfinished outer markers", () => {
  assert.deepEqual(tree(render("**try *this* and `a*b`**\n_outer __inner__ end_\n**open *ok*")), ["div",
    ["p", ["strong", "try ", ["em", "this"], " and ", ["code", "a*b"]], ["br"],
      ["em", "outer ", ["strong", "inner"], " end"], ["br"], "**open ", ["em", "ok"]]]);
  assert.deepEqual(tree(render("\\*raw\\*, \\_raw\\_, \\\\*ok*; **a\\** `x`, b**")), ["div",
    ["p", "\\*raw\\*, \\_raw\\_, \\\\", ["em", "ok"], "; ", ["strong", "a\\** ", ["code", "x"], ", b"]]]);
});

test("Tables accept optional outer pipes, escaped pipes and inline code", () => {
  const root = render("Name | Value\n:--- | ---:\n| **flag** | `a|b` |\na\\|b | c\n\na | b\n--- | --- | ---");
  assert.deepEqual(tree(root), ["div",
    ["div", ["table",
      ["thead", ["tr", ["th", "Name"], ["th", "Value"]]],
      ["tbody", ["tr", ["td", ["strong", "flag"]], ["td", ["code", "a|b"]]],
        ["tr", ["td", "a|b"], ["td", "c"]]]]],
    ["p", "a | b", ["br"], "--- | --- | ---"],
  ]);
  const table = render("a | b\n--|--\nx | tail\\|").lastElementChild.lastElementChild;
  assert.deepEqual(tree(table.lastElementChild), ["tbody", ["tr", ["td", "x"], ["td", "tail|"]]]);
});

test("A wide table scrolls independently and keeps each column's words intact", () => {
  const columns = Array.from({length: 16}, (_, i) => "ConfigurationSetting" + i);
  const source = [columns, columns.map(() => "---"), columns].map(row => row.join(" | ")).join("\n");
  const [before, scroll, after] = render("Before\n\n" + source + "\n\nAfter").children;
  assert.deepEqual([before.textContent, scroll.className, after.textContent], ["Before", "table-scroll", "After"]);
  assert.equal(scroll.tabIndex, 0);
  const table = scroll.lastElementChild;
  assert.equal(table.localName, "table");
  assert.deepEqual(table.lastElementChild.lastElementChild.children.map(cell => cell.textContent), columns);
  const css = readFileSync(new URL("../ui/markdown.css", import.meta.url), "utf8");
  assert.match(css, /\.table-scroll\s*\{[^}]*overflow-x:auto/);
  assert.match(css, /\.assistant table\s*\{[^}]*width:auto[^}]*table-layout:auto/);
  assert.doesNotMatch(css, /\.assistant table\s*\{[^}]*(min-width|width:max-content)/);
  assert.match(css, /table :is\(td,th[^}]*overflow-wrap:normal[^}]*word-break:normal/);
});

test("Every split, empty delta and final correction matches a fresh render", () => {
  const fixtures = [
    references, "- \n  [x] task", "> - [X] ~~old~~\n>   4. todo\n>   5. [ ] now\n> > **nested**\n\n---\n",
    "- first\n  - **open\n    still [here](./a%20b.md#L1-L8)**\n  - next\n- end",
    "Before\n**open\nsome plain lines\nand `literal`\nclosed** plus *another\nline*",
    "**begin\na | b\nfinish**",
    "> - a|b\r\n>   :--:|--:\r\n>   ``a`|b``|[link](./b.ts:4)\r\n>   ~~~js\n>   ---\n>   ~~~\n",
    "**[`a.js`](file:///tmp/a.js#L12)**, [docs](https://example.org/a_(b)) and <https://example.org>",
    "file:///a.js#L3, file:///b.js:8. [`a` text](javascript:alert(1)) ![x](file:///x)",
    "**file:///tmp/x.rs#L8-L12**, _https://example.org/a_(b)_ and [src](</path one/src.rs>)",
    "## Cafe\u0301 👩🏽‍💻\r\n\r\n> **試 *し***\r\n> _more_\r\n3) α\n4) β\n- x\n+ y",
    "\\```js\n\\~~~\n~~~~html\r\n  <img src=x>\r\n~~~\r\n\\~~~~\r\n~~~~~\r\n```sh\r\n**open**",
    "a|b\r\n:--|--:\r\nx|`a|b`\r\n|z|q\\||\r\n\nA|B\n--|--\n1|2\nend",
    "- <svg onload=run()>\n- [go](javascript:run())\n\n```<svg>\n</code><script>go()</script>\n```",
    "  *one* **two** _three_ `x *y* z` | next\n--|--\nx|y\n*row* more|z",
    "a|b\nwords|more\n--|--\n*again* x\r\n\r\n`open **a** b` and **new** text",
    "  `a.js`, (`b.js`);\t**c**! _d_… next | value\r\n--|--\r\nx|y",
    "`a`, **a\\** `x`, b**. \\*raw\\*, \\\\*ok*; end",
    "_part__, more_\n`open *ok*, still code`\n*open `x`, still emphasis*",
    "*start* " + "x".repeat(1024) + " **end**",
    "repeat\nrepeat\n\n\n# End\n",
  ];
  for (const text of fixtures) {
    const expected = tree(render(text), true), stream = render("");
    for (let i = 0; i <= text.length; i++) {
      const prefix = text.slice(0, i);
      const split = render(prefix);
      renderMarkdown(stream, prefix);
      assert.deepEqual(tree(stream, true), tree(split, true), `prefix ${i} of ${text}`);
      const end = stream.lastElementChild;
      renderMarkdown(stream, prefix);
      assert.equal(stream.lastElementChild, end);
      renderMarkdown(split, text);
      assert.deepEqual(tree(split, true), expected, `split ${i} of ${text}`);
      renderMarkdown(split, prefix);
      assert.deepEqual(tree(split, true), tree(stream, true), `truncate at ${i} of ${text}`);
    }
  }
  const root = render("");
  for (const text of ["a|b\nwords|more\ntail", "a|b\n--|--\nx|y", "a|b\n--|--oops", "9. a\n10. b", "2. a\n3. b", ""]) {
    renderMarkdown(root, text);
    assert.deepEqual(tree(root), tree(render(text)));
    if (text.startsWith("2.")) assert.equal(root.lastElementChild.start, 2);
  }
});

test("Element creation stays linear for streamed rows and long formatted lines", t => {
  const create = t.mock.method(document, "createElement");
  for (const [start, chunk] of [
    ["", "- **item**\n"], ["", "line\n"], ["", "- x | y\n"], ["a|b\n--|--\n", "x|y\n"],
    ["```sh\n", "echo ok\n"], ["", "*item* " + "word ".repeat(200)],
    ["- **Files** ", "[file](src/file.js#L3-L4), "], ["", "[file](file:///tmp/file.js#L1) "],
    ["**open\n", "line\n"],
  ]) {
    const root = render(start);
    create.mock.resetCalls();
    let text = start;
    for (let i = 0; i < 64; i++) renderMarkdown(root, text += chunk);
    assert.ok(create.mock.callCount() <= 4 * 64, `${chunk.slice(0, 10)} created ${create.mock.callCount()} elements`);
    assert.deepEqual(tree(root), tree(render(text)));
  }
});

test("Streaming 512 nested references preserves earlier rows and bounds element creation", t => {
  const create = t.mock.method(document, "createElement");
  let text = "- Files\n  3. [first](src/first.rs#L2)\n";
  const root = render(text);
  const list = root.children[0].children[0].lastElementChild;
  const first = list.children[0];
  create.mock.resetCalls();
  for (let i = 1; i <= 512; i++) renderMarkdown(root, text += "  1. **[file](src/file.rs#L" + i + ")**\n");
  assert.equal(list.children.length, 513);
  assert.equal(list.children[0], first);
  assert.ok(create.mock.callCount() <= 4 * 512);
  assert.deepEqual(tree(root), tree(render(text)));
});

test("Element creation stays linear for streamed inline filenames", t => {
  const create = t.mock.method(document, "createElement");
  const count = 512;
  for (const separator of [" ", ", ", ");\t", "… "]) {
    const root = render("");
    create.mock.resetCalls();
    let text = "";
    for (let i = 0; i < count; i++) renderMarkdown(root, text += "`file" + i + ".js`" + separator);
    const created = create.mock.callCount();
    assert.ok(created <= 2 * count + 1, `${JSON.stringify(separator)} created ${created} elements`);
    assert.deepEqual(tree(root), tree(render(text)));
  }
});

test("Streaming every character matches fresh output and keeps completed fences", () => {
  const root = render("");
  const fence = "````js extra\r\n  <x>\r\n```\r\n\r\n````\r\n";
  const text = fence + "a | b\n--- | ---\none | two\n\n### Done\n~~~\n**literal**";
  let first;
  for (let i = 1; i <= text.length; i++) {
    const chunk = text.slice(0, i);
    renderMarkdown(root, chunk);
    assert.deepEqual(tree(root), tree(render(chunk)));
    if (i === fence.length) first = root.children[0];
    if (first) assert.equal(root.children[0], first);
  }
  assert.equal(first.className, "codeblock");
  assert.equal(first.children[0].className, "codebar");
  assert.deepEqual(tree(first), ["div", ["div", ["span", "js"], ["button", "Copy"]],
    ["pre", ["code", ["span", "  ", ["span", "<x"], ">"], "\n```", "\n"]]]);
  assert.deepEqual(tree(root.lastElementChild), ["div", ["div", ["span", "Code"], ["button", "Copy"]],
    ["pre", ["code", "**literal**"]]]);
  renderMarkdown(root, "Replacement");
  assert.deepEqual(tree(root), ["div", ["p", "Replacement"]]);
});

test("Copy runs during the click, cleans up, restores focus and reports the result", async t => {
  const code = "  echo '<tag>'\n\n  next  ";
  const text = "```sh\n" + code + "\n```";
  const root = render("```sh\n  echo '<tag>'\n\n  draft");
  const [bar] = root.children[0].children;
  const button = bar.lastElementChild;
  renderMarkdown(root, text);
  assert.equal(root.children[0].children[0].lastElementChild, button);
  let reset, selection;
  t.mock.method(globalThis, "setTimeout", callback => { reset = callback; });
  document.execCommand = command => {
    const field = document.activeElement;
    selection = [command, field.localName, field.readOnly, field.value, field.selected, field.range];
    return true;
  };
  button.focus();
  const result = button.onclick();
  assert.deepEqual(selection, ["copy", "textarea", true, code, true, [0, code.length]]);
  assert.equal(document.body.children.length, 0);
  assert.equal(document.activeElement, button);
  await result;
  renderMarkdown(root, text);
  assert.equal(root.children[0].children[0].lastElementChild, button);
  assert.equal(button.textContent, "Copied");
  reset();
  assert.equal(button.textContent, "Copy");

  let copied;
  const clipboard = { writeText: async text => { copied = text; } };
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { clipboard } });
  document.execCommand = () => { throw new Error("Unavailable"); };
  await button.onclick();
  assert.equal(copied, code);
  assert.equal(document.body.children.length, 0);
  document.execCommand = () => false;
  clipboard.writeText = async () => { throw new Error("Denied"); };
  await button.onclick();
  assert.equal(button.textContent, "Copy failed");
  assert.equal(document.body.children.length, 0);
});
