import { readFileSync } from "node:fs"
import { expect, test } from "vitest"
import { colorLine, colorText, lineText, startSyntax, type Line } from "../src/lib/highlight"
import { Markdown, Node } from "../src/lib/markdown"
import { prettyJSON } from "../src/lib/text"

// Every sample marks the tokens it expects, so the same text is both the input and the answer.
const samples = readFileSync(new URL("../../tests/highlight.txt", import.meta.url), "utf8").split(/^=== ?/m).slice(1).map(section => {
  const [language, ...lines] = section.trimEnd().split("\n"), marked = lines.join("\n")
  return { language, marked, source: marked.replace(/‹[a-z]+ |›/g, "") }
})
const mark = (lines: Line[]) => lines.map(line => line.map(([text, kind]) => kind ? `‹${kind.replace("tok-", "")} ${text}›` : text).join("")).join("\n")
const text = (lines: Line[]) => lines.map(lineText).join("\n")
const spans = (lines: Line[]) => lines.flat().filter(([, kind]) => kind).length
const code = (markdown: Markdown) => (markdown.root.children.find(node => node instanceof Node && node.tag === "codeblock") as Node | undefined)?.children as Line[] | undefined
const fence = (language: string, source: string) => "~~~~" + language + "\n" + source + "\n~~~~"

test.each(samples)("$language marks its own tokens and leaves other text plain", ({ language, marked, source }) => {
  expect(mark(colorText(source, language))).toBe(marked)
})

test("Labels are matched by name, and an unknown language stays plain", () => {
  for (const label of ["js", "JavaScript", "ts:src/a.ts", "tsx{1,3}", "mjs title"]) expect(mark(colorText("let a", label)), label).toBe("‹keyword let› a")
  for (const label of ["brainfuck", "<svg>", "{.js}", "constructor", "math"]) expect(colorText('let "a"\n1', label), label).toEqual([[['let "a"']], [["1"]]])
})

test("A streamed fence matches a fresh one at every character and keeps its finished lines", () => {
  for (const { language, source, marked } of samples) {
    const reply = "Intro\n\n" + fence(language, source) + "\n\nEnd", stream = new Markdown()
    let lines: Line[] = []
    for (let end = 0; end <= reply.length; end++) {
      stream.update(reply.slice(0, end))
      const now = code(stream) ?? []
      expect(now, language + " at " + end).toEqual(code(new Markdown(reply.slice(0, end))) ?? [])
      // A reader can keep a selection in any line above the one still arriving.
      for (const [i, line] of lines.slice(0, -1).entries()) expect(now[i] === line).toBe(true)
      lines = now.slice()
    }
    expect(mark(code(stream)!)).toBe(marked)
  }
}, 30_000)

test("Random input in any language keeps its exact text and characters", () => {
  const pieces = ['"', "'", "`", "```", "~~~", '"""', "'''", "\\", "/*", "*/", "//", "<!--", "-->", '<a b="', "</b>", "<<EOF ", "EOF",
    "{", "}", "[", "]", "(", ")", "$", "${", "#", "@", "--", "=", ":", " ", "\t", "\n", "\n", "\r", "\r\n", "\u2028", "\0", "1.5", "word",
    "if ", "Error: ", "$ ", "\n$ ", "\n+", "\n-", "\ndiff --git a b", "\n@@ -1 +1 @@", '\n{"a":', "🧭", "👩🏽‍💻", "e\u0301", "<script>run()</script>"]
  let seed = 7541
  const random = (limit: number) => (seed = Math.imul(1664525, seed) + 1013904223 >>> 0) % limit
  for (const { language } of samples) {
    for (let i = 0; i < 200; i++) {
      const source = Array.from({ length: random(40) }, () => pieces[random(pieces.length)]).join(""), lines = colorText(source, language)
      expect(text(lines), language).toBe(source)
      expect(lines.flat().every(([part]) => part.isWellFormed())).toBe(true)
    }
  }
})

test("Hostile lines of any length cost a bounded number of spans", () => {
  // A pattern that backtracks without a bound would hang on one of these.
  const pieces = ['"', "'", "`", "\\", '\\"', "/*", "<!--", "<a ", '<a b="', "[", "[a](", "(", "{", "a", "a.", "a/", "a-", "a=", "a: ",
    "- ", "1", "1-", "1:", "2026-", " ", "\t", "$", "$(", "&&a ", "<<A ", "#", "@a", " --a", "**", "**a", "a::", "at ", "=/", "=/[",
    "Error", "Error.", "a=b ", "1 ", "error", "🧭"]
  for (const { language } of samples) for (const lead of ["", '"', "1: ", "$ "]) for (const piece of pieces) {
    const source = lead + piece.repeat(5_000), { line } = colorLine(source, startSyntax(language))
    if (lineText(line) !== source || spans([line]) > 2000) expect.fail(language + " " + lead + piece)
  }
}, 60_000)

test("A very long block stops adding spans and keeps its text", () => {
  const source = "const a = f(1);\n".repeat(20_000), lines = colorText(source, "js")
  expect(text(lines)).toBe(source)
  expect(lines.length).toBe(20_001)
  expect(spans(lines)).toBeLessThanOrEqual(8000)
  expect(lines.at(-2)).toEqual([["const a = f(1);"]])
  // Lines without tokens count too, so a huge plain log stops being searched.
  expect(spans(colorText("quiet line\n".repeat(8000) + "ERROR", "log"))).toBe(0)
})

test("Finishing a reply formats JSON once and leaves every other line in place", () => {
  const ready = prettyJSON('{"done":true}')!
  const reply = new Markdown([fence("diff", "@@ -1 +1 @@\n-old\n+new"), fence("json", '{"b":1,"a":[],"b":2}'), fence("json", ready), fence("json", '{"partial":')].join("\n\n"))
  const blocks = reply.root.children as Node[], before = blocks.map(block => block.children.slice())
  reply.format()
  const shown = blocks.map(block => mark(block.children as Line[]))
  expect(shown[0]).toBe("‹hunk @@ -1 +1 @@›\n‹removed -old›\n‹added +new›")
  expect(shown[1]).toBe("{\n  ‹key \"b\"›: ‹number 1›,\n  ‹key \"a\"›: [],\n  ‹key \"b\"›: ‹number 2›\n}")
  for (const i of [0, 2, 3]) expect(blocks[i].children.every((line, n) => line === before[i][n])).toBe(true)
  const { stamp } = reply.root
  reply.format()
  expect(reply.root.stamp).toBe(stamp)
})

test("A reply that is only JSON becomes one colored block with lossless text", () => {
  const source = '{"id":12345678901234567890,"html":"<b>~~~</b>","list":[1.50]}', reply = new Markdown(source)
  reply.format()
  expect(reply.root.children.length).toBe(1)
  expect(reply.root.text).toBe(prettyJSON(source))
  expect(mark(code(reply)!)).toContain('‹key "html"›: ‹string "<b>~~~</b>"›')
})
