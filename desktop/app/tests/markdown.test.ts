import { expect, test } from "vitest"
import { Markdown, Node, type Child } from "../src/lib/markdown"
import { parseLink, viewerLink } from "../src/lib/links"
import { lineText } from "../src/lib/highlight"

type Tree = string | (string | undefined | number | boolean | Tree)[]
const render = (text: string) => new Markdown(text).root
function tree(node: Child, details = false): Tree {
  if (typeof node === "string") return node
  if (!(node instanceof Node)) return lineText(node)
  if (node.tag === "codeblock") return ["codeblock", node.language!, node.text]
  const { task, title, start, checked, align } = node
  return [node.tag, ...details ? [task, title, start, checked, align] : [], ...node.children.map(child => tree(child, details))]
}
const nodes = (node: Node): Node[] => [node, ...node.children.flatMap(child => child instanceof Node ? nodes(child) : [])]

test("Conversation blocks keep line breaks, emphasis, numbering and literal code", () => {
  const root = render("## Run `a_b`\n\n**Try `*x*`** now\nnext_line\n- *one*\n- _two_\n3. three\n4. four\n> __note__\n> end")
  expect(tree(root)).toEqual(["root",
    ["h2", "Run ", ["code", "a_b"]],
    ["p", ["strong", "Try ", ["code", "*x*"]], " now", ["br"], "next_line"],
    ["ul", ["li", ["em", "one"]], ["li", ["em", "two"]]],
    ["ol", ["li", "three"], ["li", "four"]],
    ["blockquote", ["strong", "note"], ["br"], "end"],
  ])
  expect((root.children[3] as Node).start).toBe(3)
})

test("HTML, unsafe URLs, images and unfinished markers stay text", () => {
  const raw = '<img src=x onerror=alert(1)> [go](javascript:alert(1)) ![x](https://example.org) **open `'
  expect(tree(render(raw))).toEqual(["root", ["p", raw]])
  const output = "</code></pre><script>run()</script>\n**literal**\n\\```"
  expect(tree(render("\\```js\n```<svg>\r\n" + output))).toEqual(["root", ["p", "\\```js"], ["codeblock", "<svg>", output]])
  const code = '[run](file:///tmp/x) {"tool":"shell","input":"<b>"}'
  expect(tree(render("`" + code + "`\n~~~json\n" + code + "\n~~~"))).toEqual(["root", ["p", ["code", code]], ["codeblock", "json", code]])
})

const tools = "file:///workspace/heldout/cli/assets/tools.json#L83-L97"
const references = "---\n- **Files**\n  3. **[tools.json](" + tools + ") and\n" +
  "     [`main.rs`](cli/src/main.rs#L9)**\n  4. More in [/tmp/a.js](/tmp/a.js:20:4)\n- Done"

test("Dividers and wrapped file references stay inside their nested list items", () => {
  expect(tree(render(references))).toEqual(["root", ["hr"], ["ul",
    ["li", ["strong", "Files"], ["ol",
      ["li", ["strong", ["link", "tools.json:83-97"], " and", ["br"], ["link", "main.rs:9"]]],
      ["li", "More in ", ["link", "a.js:20:4"]]]],
    ["li", "Done"]]])
  expect(tree(render("***\n* * *\n - - - \n___\nno --- rule"))).toEqual(["root", ["hr"], ["hr"], ["hr"], ["hr"], ["p", "no --- rule"]])
  expect(tree(render("**" + tools + "**, **see file:///tmp/file.js#L4**"))).toEqual(["root",
    ["p", ["strong", ["link", "tools.json:83-97"]], ", ", ["strong", "see ", ["link", "file.js:4"]]]])
})

const web = "https://example.org/a_(b)?a=1&b=2#intro"
test.each<[text: string, href: string, label: string, title?: string]>([
    ["[tools.json](" + tools + ")", tools, "tools.json:83-97", "/workspace/heldout/cli/assets/tools.json:83-97"],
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
])("%s names its destination and keeps it unchanged", (text, href, label, title = href) => {
  const [link] = (render(text).children[0] as Node).children as Node[]
  expect([link.tag, link.href, link.title, link.text]).toEqual(["link", href, title, label])
})

test("Malformed destinations and unsupported schemes never become links", () => {
  for (const href of [
    "", "#anchor", "//host/a", "file://remote/foo", "file:////host/a", "file:/tmp/x",
    "javascript:alert(1)", "JAVASCRIPT:1", "javascript%3Aalert(1)", "data:text/html,<svg>",
    "mailto:user@example.org", "http://example.org", "ftp://example.org", "command:run",
    "https://", "https:///a", "https://u:p@example.org", "https://host:99999", "https://bad host",
    "https://host/%0D%0A", "/tmp/%", "./x%00y", "a\\b", "a%5Cb", "x.js#L9-L2", "x.js?query",
  ]) {
    const text = "[go](" + href + ")"
    expect(tree(render(text)), text).toEqual(["root", ["p", text]])
    expect(parseLink(href), href).toBeUndefined()
  }
  const raw = '![image](file:///x) <img src="https://example.org"> <script>run()</script> [x](file:///open'
  expect(tree(render(raw))).toEqual(["root", ["p", raw]])
})

test("Links resolve relative to their document and preserve line ranges", () => {
  expect(viewerLink("src/a.ts:17:2")).toEqual({ path: "src/a.ts", line: 17 })
  expect(viewerLink("file:///a%20b.js#L3-L5", "guide/a.md")).toEqual({ path: "/a b.js", line: 3, endLine: 5 })
  expect(viewerLink("../a.md:3-9", "docs/start.md")).toEqual({ path: "docs/../a.md", line: 3, endLine: 9 })
  for (const bad of ["https://example.org", "file://remote/x", "//example.org/x", "x%00", "%", "a#L2-L1", "javascript:run()"]) {
    expect(viewerLink(bad), bad).toBeUndefined()
  }
})

test("Quoted lists keep checked and unchecked tasks", () => {
  const root = render("> ## Plan ##\n> 2) [x] ~~old~~\n>    - [ ] ***new***\n>    - [X] tested\n> > Note\n\nEnd")
  expect(tree(root)).toEqual(["root", ["blockquote", ["h2", "Plan"],
    ["ol", ["li", ["check"], ["del", "old"], ["ul",
      ["li", ["check"], ["em", ["strong", "new"]]], ["li", ["check"], "tested"]]]],
    ["blockquote", "Note"]], ["p", "End"]])
  expect(nodes(root).filter(node => node.tag === "check").map(node => [node.checked, node.parent!.task])).toEqual([[true, true], [false, true], [true, true]])
})

test("Tables and fences respect the surrounding quote and list", () => {
  const root = render("> - Key | Value\n>   :--: | --:\n>   ``a `| b`` | [src](src/a.js#L2)\n" +
    ">   ```js\n>     **literal**\n>   ```")
  expect(tree(root)).toEqual(["root", ["blockquote", ["ul", ["li",
    ["table", ["thead", ["tr", ["th", "Key"], ["th", "Value"]]], ["tbody", ["tr", ["td", ["code", "a `| b"]], ["td", ["link", "src:2"]]]]],
    ["codeblock", "js", "  **literal**"]]]]])
  expect(nodes(root).filter(node => /^t[hd]$/.test(node.tag)).map(cell => cell.align)).toEqual(["center", "right", "center", "right"])
})

test("Nested emphasis preserves inline code and unfinished outer markers", () => {
  expect(tree(render("**try *this* and `a*b`**\n_outer __inner__ end_\n**open *ok*"))).toEqual(["root",
    ["p", ["strong", "try ", ["em", "this"], " and ", ["code", "a*b"]], ["br"],
      ["em", "outer ", ["strong", "inner"], " end"], ["br"], "**open ", ["em", "ok"]]])
  expect(tree(render("\\*raw\\*, \\_raw\\_, \\\\*ok*; **a\\** `x`, b**"))).toEqual(["root",
    ["p", "\\*raw\\*, \\_raw\\_, \\\\", ["em", "ok"], "; ", ["strong", "a\\** ", ["code", "x"], ", b"]]])
})

test("Tables accept optional outer pipes, escaped pipes and inline code", () => {
  expect(tree(render("Name | Value\n:--- | ---:\n| **flag** | `a|b` |\na\\|b | c\n\na | b\n--- | --- | ---"))).toEqual(["root",
    ["table",
      ["thead", ["tr", ["th", "Name"], ["th", "Value"]]],
      ["tbody", ["tr", ["td", ["strong", "flag"]], ["td", ["code", "a|b"]]],
        ["tr", ["td", "a|b"], ["td", "c"]]]],
    ["p", "a | b", ["br"], "--- | --- | ---"],
  ])
  expect(tree(render("a | b\n--|--\nx | tail\\|"))).toEqual(["root", ["table", ["thead", ["tr", ["th", "a"], ["th", "b"]]], ["tbody", ["tr", ["td", "x"], ["td", "tail|"]]]]])
})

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
    "````js extra\r\n  <x>\r\n```\r\n\r\n````\r\na | b\n--- | ---\none | two\n\n### Done\n~~~\n**literal**",
  ]
  for (const text of fixtures) {
    const expected = JSON.stringify(tree(render(text), true)), stream = new Markdown()
    const same = (markdown: Markdown, wanted: string, label: string) => {
      if (JSON.stringify(tree(markdown.root, true)) !== wanted) expect.fail(label + " of " + text)
    }
    for (let i = 0; i <= text.length; i++) {
      const prefix = text.slice(0, i), split = new Markdown(prefix), partial = JSON.stringify(tree(split.root, true))
      stream.update(prefix)
      same(stream, partial, "prefix " + i)
      const { stamp } = stream.root
      stream.update(prefix)
      expect(stream.root.stamp).toBe(stamp)
      split.update(text)
      same(split, expected, "split " + i)
      split.update(prefix)
      same(split, partial, "truncated at " + i)
    }
  }
  const stream = new Markdown()
  for (const text of ["a|b\nwords|more\ntail", "a|b\n--|--\nx|y", "a|b\n--|--oops", "9. a\n10. b", "2. a\n3. b", ""]) {
    stream.update(text)
    expect(tree(stream.root, true)).toEqual(tree(render(text), true))
  }
}, 30_000)

test("New nodes stay linear while rows, long lines and inline names stream in", () => {
  for (const [start, chunk, each] of [
    ["", "- **item**\n", 4], ["", "line\n", 4], ["", "- x | y\n", 4], ["a|b\n--|--\n", "x|y\n", 4],
    ["```sh\n", "echo ok\n", 4], ["", "*item* " + "word ".repeat(200), 4],
    ["- **Files** ", "[file](src/file.js#L3-L4), ", 4], ["", "[file](file:///tmp/file.js#L1) ", 4],
    ["**open\n", "line\n", 4], ["- Files\n  3. [first](src/first.rs#L2)\n", "  1. **[file](src/file.rs#L1)**\n", 4],
    ...[" ", ", ", ");\t", "… "].map(separator => ["", "`file.js`" + separator, 2] as const),
  ] as [string, string, number][]) {
    const stream = new Markdown(start), seen = new Set<Node>()
    let text = start
    for (let i = 0; i < 256; i++) {
      stream.update(text += chunk)
      // Only the last rows can be new, so the walk stays short.
      for (const node of nodes(stream.root)) seen.add(node)
    }
    expect(seen.size, chunk.slice(0, 10)).toBeLessThanOrEqual(each * 256 + 10)
    expect(tree(stream.root)).toEqual(tree(render(text)))
  }
})

test("A change reaches every node above it and no finished one beside it", () => {
  const stream = new Markdown("Done\n\n- first\n- sec"), [done, list] = stream.root.children as Node[], [first, second] = list.children as Node[]
  const before = [done, first, second, list, stream.root].map(node => node.stamp)
  stream.update("Done\n\n- first\n- second")
  const now = (stream.root.children as Node[]).slice(0, 1).concat((list.children as Node[]), list, stream.root)
  expect(now.map((node, i) => node.stamp === before[i])).toEqual([true, true, false, false, false])
  expect(now[0] === done && now[1] === first).toBe(true)
})

test("Only a block that is nothing but a formula is marked as one", () => {
  const equations = (text: string) => {
    const reply = new Markdown(text)
    reply.format()
    return nodes(reply.root).flatMap(node => node.equation ?? [])
  }
  expect(equations("$$x^2$$\n\n\\[y\\]\n\nBoth $$z$$ here\n\n$$`code`$$\n\n```math\na+b\n```")).toEqual(["x^2", "y", "a+b"])
  expect(equations("```latex\n" + "x".repeat(5000) + "\n```")).toEqual([])
})
