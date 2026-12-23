import assert from "node:assert/strict";
import {test} from "node:test";
import {readFileSync} from "node:fs";
import {highlight, paintLine, startSyntax} from "../ui/highlight.js";
import {renderMarkdown} from "../ui/markdown.js";
import {formatOutput, prettyJSON} from "../ui/outputs.js";

// Text stays a string here, so markup in a sample could never pass as an element.
class Element {
  childNodes = [];
  className = "";
  constructor(localName) { this.localName = localName; }
  append(...nodes) {
    for (const node of nodes) if (node instanceof Element) node.parentNode = this;
    this.childNodes.push(...nodes);
  }
  replaceChildren(...nodes) { this.childNodes = []; this.append(...nodes); }
  removeChild(node) { assert.equal(this.childNodes.pop(), node); }
  setAttribute(name, value) { this[name] = value; }
  get lastChild() { return this.childNodes.at(-1); }
  get lastElementChild() { return this.childNodes.findLast(node => node instanceof Element) ?? null; }
  get textContent() { return this.childNodes.map(node => node.textContent ?? node).join(""); }
  set textContent(value) { this.replaceChildren(value); }
  get descendants() { return this.childNodes.flatMap(node => node instanceof Element ? [node, ...node.descendants] : [node]); }
  matches(name) { return name[0] === "." ? this.className === name.slice(1) : this.localName === name; }
  querySelectorAll(selector) {
    return this.descendants.filter(node => node instanceof Element && selector.split(",").some(path => {
      const names = path.split(" ");
      if (!node.matches(names.pop())) return false;
      for (let up = node.parentNode; up && names.length; up = up.parentNode) if (up.matches(names.at(-1))) names.pop();
      return !names.length;
    }));
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
}
globalThis.document = {createElement: name => new Element(name)};

// Every sample marks the tokens it expects, so the same text is both the input and the answer.
const samples = readFileSync(new URL("highlight.txt", import.meta.url), "utf8").split(/^=== ?/m).slice(1).map(section => {
  const [language, ...lines] = section.trimEnd().split("\n");
  const marked = lines.join("\n");
  return {language, marked, source: marked.replace(/‹[a-z]+ |›/g, "")};
});
const kinds = new Set(samples.flatMap(({marked}) => Array.from(marked.matchAll(/‹([a-z]+) /g), ([, kind]) => kind)));

function code(language, text) {
  const node = new Element("code");
  highlight(node, language, text);
  return node;
}
const row = node => typeof node === "string" ? node : node.childNodes.map(child =>
  typeof child === "string" ? child : `‹${child.className.replace("tok-", "")} ${child.textContent}›`).join("");
const mark = node => node.childNodes.map(row).join("");
const tree = node => typeof node === "string" ? node : [node.localName, node.className, ...node.childNodes.map(tree)];
const fence = ({language, source}) => "~~~~" + language + "\n" + source + "\n~~~~";
const spans = node => node.descendants.filter(child => child instanceof Element).length;

// The browser parses none of this. Every node is a plain span or a string of the source.
function checkText(node, text, label) {
  assert.equal(node.textContent, text, label);
  for (const child of node.descendants) {
    if (typeof child === "string") assert.ok(child.isWellFormed(), "split character in " + label);
    else assert.ok(child.localName === "span" && kinds.has(child.className.replace("tok-", "") || "comment"), label);
  }
}

test("Each language marks its own tokens and leaves other text plain", () => {
  for (const {language, marked, source} of samples) {
    assert.equal(mark(code(language, source)), marked, language || "unlabelled");
  }
});

test("Labels are matched by name, and an unknown language stays plain", () => {
  for (const label of ["js", "JavaScript", "ts:src/a.ts", "tsx{1,3}", "mjs title"]) {
    assert.equal(mark(code(label, "let a")), "‹keyword let› a", label);
  }
  for (const label of ["brainfuck", "<svg>", "{.js}", "constructor", "math"]) {
    assert.deepEqual(code(label, 'let "a"\n1').childNodes, ['let "a"', "\n1"], label);
  }
});

test("A streamed fence matches a fresh render at every character and keeps its finished lines", () => {
  for (const sample of samples) {
    const text = "Intro\n\n" + fence(sample) + "\n\nEnd";
    const stream = new Element("article");
    let lines = [];
    for (let end = 0; end <= text.length; end++) {
      const fresh = new Element("article");
      renderMarkdown(stream, text.slice(0, end));
      renderMarkdown(fresh, text.slice(0, end));
      assert.deepEqual(tree(stream), tree(fresh), sample.language + " at " + end);
      const now = stream.querySelector("pre code")?.childNodes ?? [];
      // A reader can keep a selection in any line above the one still arriving.
      for (const [i, line] of lines.slice(0, -1).entries()) assert.equal(now[i], line);
      lines = now.slice();
    }
    assert.equal(mark(stream.querySelector("pre code")), sample.marked);
  }
});

test("Random input in any language keeps its exact text, characters and span markup", () => {
  const pieces = ['"', "'", "`", "```", "~~~", '"""', "'''", "\\", "/*", "*/", "//", "<!--", "-->", '<a b="', "</b>", "<<EOF ", "EOF",
    "{", "}", "[", "]", "(", ")", "$", "${", "#", "@", "--", "=", ":", " ", "\t", "\n", "\n", "\r", "\r\n", "\u2028", "\0", "1.5", "word",
    "if ", "Error: ", "$ ", "\n$ ", "\n+", "\n-", "\ndiff --git a b", "\n@@ -1 +1 @@", '\n{"a":', "🌿", "👩🏽‍💻", "e\u0301", "<script>run()</script>"];
  let seed = 7541;
  const random = limit => (seed = Math.imul(1664525, seed) + 1013904223 >>> 0) % limit;
  for (const {language} of samples) {
    for (let i = 0; i < 200; i++) {
      const text = Array.from({length: random(40)}, () => pieces[random(pieces.length)]).join("");
      const node = code(language, text), before = tree(node);
      checkText(node, text, language + " " + JSON.stringify(text));
      highlight(node, language);
      assert.deepEqual(tree(node), before, "Repainting changed " + JSON.stringify(text));
    }
  }
});

test("Hostile lines of any length cost a bounded number of spans", () => {
  // A pattern that backtracks without a bound would hang on one of these.
  // Every line is longer than the part that gets colored.
  const pieces = ['"', "'", "`", "\\", '\\"', "/*", "<!--", "<a ", '<a b="', "[", "[a](", "(", "{", "a", "a.", "a/", "a-", "a=", "a: ",
    "- ", "1", "1-", "1:", "2026-", " ", "\t", "$", "$(", "&&a ", "<<A ", "#", "@a", " --a", "**", "**a", "a::", "at ", "=/", "=/[",
    "Error", "Error.", "a=b ", "1 ", "error", "🌿"];
  for (const {language} of samples) {
    for (const lead of ["", '"', "1: ", "$ "]) {
      for (const piece of pieces) {
        const line = lead + piece.repeat(5_000), node = new Element("code");
        paintLine(node, line, startSyntax(language));
        checkText(node, line, language + " " + lead + piece);
        assert.equal(node.childNodes.length, 1);
        assert.ok(spans(node) <= 2001);
      }
    }
  }
});

test("A very long block stops adding spans, keeps one child per line and keeps its text", () => {
  const text = "const a = f(1);\n".repeat(20_000);
  const node = code("js", text);
  assert.equal(node.textContent, text);
  assert.equal(node.childNodes.length, 20_001);
  assert.ok(spans(node) <= 8000);
  assert.equal(typeof node.childNodes[0], "object");
  assert.equal(node.childNodes.at(-2), "\nconst a = f(1);");
  // Lines without tokens count too, so a huge plain log stops being searched.
  assert.equal(spans(code("log", "quiet line\n".repeat(8000) + "ERROR")), 0);
});

test("Finishing a reply formats JSON once and leaves every other line in place", () => {
  const patch = "@@ -1 +1 @@\n-old\n+new", ready = prettyJSON('{"done":true}');
  const source = [fence({language: "diff", source: patch}), fence({language: "json", source: '{"b":1,"a":[],"b":2}'}),
    fence({language: "json", source: ready}), fence({language: "json", source: '{"partial":'})].join("\n\n");
  const article = new Element("article");
  renderMarkdown(article, source);
  const blocks = article.querySelectorAll("pre code"), [diff, raw, done, partial] = blocks;
  const nodes = () => blocks.map(block => block.childNodes.slice());
  const before = nodes();
  formatOutput(article, source);
  assert.equal(mark(diff), "‹hunk @@ -1 +1 @@›\n‹removed -old›\n‹added +new›");
  assert.equal(mark(raw), "{\n  ‹key \"b\"›: ‹number 1›,\n  ‹key \"a\"›: [],\n  ‹key \"b\"›: ‹number 2›\n}");
  for (const [i, block] of [[0, diff], [2, done], [3, partial]]) {
    assert.equal(block.childNodes.length, before[i].length);
    before[i].forEach((node, line) => assert.equal(block.childNodes[line], node));
  }
  const after = nodes();
  formatOutput(article, source);
  nodes().forEach((block, i) => block.forEach((node, line) => assert.equal(node, after[i][line])));
});

test("A reply that is only JSON becomes one colored block with lossless text", () => {
  const source = '{"id":12345678901234567890,"html":"<b>~~~</b>","list":[1.50]}';
  const article = new Element("article");
  for (let i = 0; i < 2; i++) {
    renderMarkdown(article, source);
    formatOutput(article, source);
    assert.equal(article.childNodes.length, 1);
    const node = article.querySelector("pre code");
    checkText(node, prettyJSON(source), "json reply");
    assert.equal(node.textContent.replace(/\s/g, ""), source);
    assert.ok(mark(node).includes('‹key "html"›: ‹string "<b>~~~</b>"›'));
  }
});

test("Copy hands over the source behind the colors", async t => {
  let copied;
  t.mock.method(globalThis, "setTimeout", () => {});
  Object.defineProperty(globalThis, "navigator", {configurable: true, value: {clipboard: {writeText: async text => { copied = text; }}}});
  for (const sample of samples) {
    const article = new Element("article");
    renderMarkdown(article, fence(sample));
    await article.querySelector("button").onclick();
    assert.equal(copied, sample.source, sample.language);
  }
});
