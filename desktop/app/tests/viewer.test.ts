// @vitest-environment happy-dom
import { beforeEach, describe, expect, test, vi } from "vitest"
import type { ChangedFiles, Document, FileRow, ViewRequest } from "../src/bridge/data"
import { bytes, describeFile, initialMode, pictured, rendered } from "../src/lib/files"
import { viewerLink } from "../src/lib/links"
import { framed, hexDump, parseTable, preview, views } from "../src/lib/preview"
import { Viewer } from "../src/state/viewer"
import { handClock } from "./clock"
import { FakeBridge } from "./page"

describe("Files", () => {
  test("Each kind of file opens in the view that suits it", () => {
    for (const [paths, first, withLine] of [
      ["a.MD a.markdown a.html a.htm a.svg a.csv a.ipynb a.json", "render", "file"],
      ["a.PDF a.png a.jpeg a.webp b.mp4 c.mp3 d.woff2 e.zip f.tar.gz g.docx h.heic", "render", "render"],
      ["a.rs Makefile a.log.gz b.sqlite noextension .zshrc", "file", "file"],
    ] as const)
      for (const path of paths.split(" ")) {
        expect([initialMode({ path }), initialMode({ path, line: 3 }), initialMode({ path, view: "file" })], path).toEqual([first, withLine, withLine])
        expect([pictured(path), rendered(path)], path).toEqual([first === "render" && withLine === "render", first !== withLine])
      }
    expect([initialMode({}), initialMode({ path: "a.md", view: "diff" }), initialMode({ path: "a.rs", view: "render" })]).toEqual(["diff", "diff", "file"])
    expect([1, 999, 1500, 37e6].map(bytes)).toEqual(["1 byte", "999 bytes", "1.5 KB", "37 MB"])
  })

  test.each([
    ["src/Dockerfile.dev", "", "Dockerfile"], ["GNUmakefile", "", "Makefile"], ["Gemfile", "", "Ruby"], ["bin/run", "#!/usr/bin/env -S python3 -u\n", "Python"],
    ["bin/go", "#!/bin/zsh -e", "Shell"], ["tool", "#!/usr/bin/env node", "JavaScript"], ["server.log.gz", "", "Log"], [".gitignore", "", "Patterns"],
    ["notes", "plain", "Text"], ["a.weird", "", "WEIRD"],
  ])("Names and first lines give a file its language: %s", (path, text, name) => expect(describeFile(path, text)).toBe(name))

  test("Links resolve against their document and keep line ranges", () => {
    expect(viewerLink("src/a.ts:17:2")).toEqual({ path: "src/a.ts", line: 17 })
    expect(viewerLink("file:///a%20b.js#L3-L5", "guide/a.md")).toEqual({ path: "/a b.js", line: 3, endLine: 5 })
    expect(viewerLink("../a.md:3-9", "docs/start.md")).toEqual({ path: "docs/../a.md", line: 3, endLine: 9 })
    for (const bad of ["https://example.org", "file://remote/x", "//example.org/x", "x%00", "%", "a#L2-L1", "javascript:run()"])
      expect(viewerLink(bad), bad).toBeUndefined()
  })

  test("Tables keep quoted cells, find their separator and stop at the row limit", () => {
    expect(parseTable('a,"b, c"\r\n"x ""y""\nz",2\n').rows).toEqual([["a", "b, c"], ['x "y"\nz', "2"]])
    expect(parseTable("a;b\n1;2,5").rows).toEqual([["a", "b"], ["1", "2,5"]])
    expect(parseTable("a,b\tc", true).rows).toEqual([["a,b", "c"]])
    expect(parseTable('open,"never closed\nnext').rows).toEqual([["open", "never closed\nnext"]])
    const long = parseTable("a,b\n".repeat(50_000))
    expect([long.rows.length, long.total, parseTable("").rows.length]).toEqual([2000, 50_000, 0])
  })

  test.each<[string, string, Document, object]>([
    ["a notice", "a.rs", { kind: "source", notice: "Too large." }, { kind: "notice", text: "Too large." }],
    ["a table", "a.csv", { kind: "table", text: "n,€\nx,3.5\n" }, { kind: "table", head: ["n", "€"], rows: [[{ text: "x", number: false }, { text: "3.5", number: true }]], status: "1 row × 2 columns" }],
    ["a spreadsheet", "a.xlsx", { kind: "table", rows: [["n"], ["1"]], total: 9 }, { kind: "table", status: "First 1 row of 8 rows × 1 column" }],
    ["an empty table", "a.csv", { kind: "table", text: "" }, { kind: "notice", text: "This table is empty." }],
    ["a damaged notebook", "a.ipynb", { kind: "notebook", text: "{" }, { kind: "notice" }],
    ["an archive", "a.zip", { kind: "archive", entries: [["src/", 0], ["src/a.rs", 1500]], total: 3, partial: true, size: 2000 }, {
      kind: "archive", status: "First 2 of 3 items · 2 KB", entries: [{ path: "src/", folder: "", name: "src/", size: "" }, { path: "src/a.rs", folder: "src/", name: "a.rs", size: "1.5 KB" }],
    }],
    ["a document", "a.docx", { kind: "document", text: "One\nTwo" }, { kind: "document", paragraphs: ["One", "Two"], status: "Text only" }],
    ["unknown bytes", "a.bin", { kind: "binary", type: "Data", size: 3, hex: "QUIA" }, { kind: "binary", size: "3 bytes" }],
    ["minified JSON", "a.json", { kind: "json", text: '{"a":"' + "x".repeat(500) + '"}' }, { kind: "source", status: "3 lines · formatted" }],
    ["a clipped file", "a.log", { kind: "source", text: "a\nb\n", clipped: true, size: 5000, encoding: "UTF-16" }, { kind: "source", lines: ["a", "b"], status: "2 lines · UTF-16 · first 4 bytes of 5 KB" }],
    ["a diff", "a.rs", { kind: "diff", text: "@@ -1 +1,2 @@\n-a\n+b\n+c\n" }, { kind: "diff", plus: 2, minus: 1, fresh: -1, status: "1 hunk" }],
    ["a picture", "a.png", { kind: "image", data: "data:image/png;base64,AA", type: "PNG", size: 1 }, { kind: "image", url: "data:image/png;base64,AA", card: { type: "PNG" } }],
  ])("A file becomes data that a screen can draw: %s", (_, path, result, expected) => expect(preview(path, result)).toMatchObject(expected))

  test("Cells of a notebook keep their text, and only plain pictures become images", () => {
    const code = (outputs: unknown[]) => ({ cell_type: "code", source: ["a = 1\n", "b"], execution_count: 2, outputs })
    const text = JSON.stringify({ metadata: { kernelspec: { language: "julia" } }, cells: [
      { cell_type: "markdown", source: "# <b>" }, null, { cell_type: "raw", source: "" },
      code([{ output_type: "stream", text: "\u001b[31mred\u001b[0m" }, { output_type: "error", ename: "E", evalue: "bad" },
        { data: { "image/png": "AAAA\n", "text/plain": "x" } }, { data: { "image/png": '"><script>', "text/plain": "x" } }, { data: { "text/html": "<b>" } }, {}]),
    ] })
    expect(preview("a.ipynb", { kind: "notebook", text })).toMatchObject({ status: "4 cells", cells: [{ kind: "markdown", text: "# <b>" }, {
      kind: "code", language: "julia", count: 2, text: "a = 1\nb", outputs: [
        { kind: "text", text: "red", failed: false }, { kind: "text", text: "E: bad", failed: true }, { kind: "image", url: "data:image/png;base64,AAAA" },
        { kind: "text", text: "x" }, { kind: "live" }],
    }] })
    expect(hexDump(btoa("AB\0C"), 3)).toBe("0000  41 42 00  AB·\n0003  43        C")
  })

  test("A framed page loses what could run, load or navigate", () => {
    const page = framed('<h1>Report</h1><script>run()</script><meta http-equiv="refresh" content="0"><link href="https://x"><iframe></iframe><a href="https://x">go</a><style>b{}</style>')
    expect(page).toContain("default-src 'none'")
    expect(page).toContain("<h1>Report</h1><a>go</a><style>b{}</style>")
    expect(page).not.toMatch(/<script|refresh|<link|<iframe|https:/)
  })

  test("A file offers the views it has", () => {
    const modes = (path: string, diff = false, text = "") => views(path, { kind: "source", text }, diff ? "diff" : "render", diff).map(({ mode }) => mode)
    expect([modes("a.md"), modes("a.md", true), modes("a.png"), modes("a.json", false, "{}")]).toEqual([["render", "file"], ["diff", "file"], [], ["diff", "render"]])
  })
})

const hunk = (i: number) => "@@ -" + i + " +" + i + " @@\n-old " + i + "\n+new " + i + "\n"

function setup() {
  const { timers, pass } = handClock(), files = new Map<string, Partial<Document> | Promise<Partial<Document>>>(), groups: ChangedFiles[] = []
  const bridge = new FakeBridge(), viewing: (string | null)[] = [], ui = { covered: false, focused: 0, closed: 0 }
  Object.assign(bridge.answers, {
    code_files: () => groups.map((group) => ({ ...group })),
    view_reveal: () => null,
    view_load: async ({ request: { path, agent } }: { request: ViewRequest }) => {
      if (!files.has(path!)) throw "File removed or outside this project."
      return { path, agent: agent || "lead", reveal: true, ...(await files.get(path!)) }
    },
  })
  const viewer = new Viewer({ bridge, timers, viewing: (agent) => viewing.push(agent), covered: () => ui.covered })
  viewer.focus = () => ui.focused++
  viewer.closed = () => ui.closed++
  viewer.reset("r")
  const state = viewer.state.get, settle = () => vi.waitFor(() => expect(state().busy).toBe(false))
  let seq = 0
  return {
    viewer, state, files, groups, bridge, viewing, ui, settle, item: () => state().shown!.item,
    loads: () => bridge.calls.filter(({ name }) => name === "view_load").length,
    async change(path: string, agent_id = "lead", more: Partial<FileRow> = {}, live = true) {
      viewer.file({ run_id: "r", agent_id, path, seq: ++seq, ...more } as FileRow, live)
      pass(100)
      await settle()
    },
  }
}

describe("Viewer", () => {
  beforeEach(() => localStorage.clear())

  test("A late answer never replaces the file that was asked for later", async () => {
    const { viewer, files, state, settle } = setup()
    let finish = (_: Partial<Document>) => {}
    files.set("slow", new Promise((resolve) => (finish = resolve)))
    files.set("main.ts", { kind: "source", text: "const a = 1\n" })
    const pending = viewer.open({ path: "slow" })
    await viewer.open({ path: "main.ts", line: 1 })
    finish({ kind: "source", text: "late" })
    await pending
    await settle()
    expect(state()).toMatchObject({ canBack: false, shown: { title: "main.ts", label: "TypeScript", item: { line: 1 }, preview: { lines: ["const a = 1"] } } })
  })

  test("The way back is bounded, survives a restart by run and stores no contents", async () => {
    const { viewer, files, state, settle, viewing } = setup()
    for (let n = 0; n < 25; n++) {
      files.set(n + ".rs", { kind: "source", text: "private" })
      await viewer.open({ path: n + ".rs", agent: "w1", line: 3, endLine: 7 })
    }
    const stored = () => JSON.parse(localStorage.getItem("heldout.viewer.v1.r")!)
    expect([stored().entries.length, stored().entries[0].path]).toEqual([20, "5.rs"])
    viewer.position = () => ({ top: 190, left: 26 })
    await viewer.move(-1)
    await viewer.move(-1)
    files.set("new.js", { kind: "source", text: "private" })
    await viewer.open({ path: "new.js", agent: "w2" }, true)
    expect([stored().entries.length, state().canForward, viewing]).toEqual([19, false, ["w1", "w2"]])
    expect(JSON.stringify(stored())).not.toMatch(/private/)
    viewer.save()
    viewer.reset("other")
    expect([state().open, state().shown]).toEqual([false, null])
    viewer.reset("r")
    await settle()
    expect(state()).toMatchObject({ open: true, wide: true, canBack: true, shown: { item: { path: "new.js", agent: "w2", top: 190, left: 26 } } })
  })

  test("A file that was on its way when the app ended stays closed at the next start", async () => {
    const first = setup()
    first.files.set("a.rs", { kind: "source", text: "x" })
    await first.viewer.open({ path: "a.rs" })
    first.files.set("a.rs", new Promise(() => {}))
    first.viewer.reset("r")
    // Nothing answered, so the storage still says that it reads.
    const { viewer, files, state, item } = setup()
    expect([state().open, state().busy]).toEqual([false, false])
    files.set("a.rs", { kind: "source", text: "x" })
    await viewer.open()
    expect(item().path).toBe("a.rs")
  })

  test("Live changes load only what is on screen, once, and keep the reader at their hunk", async () => {
    const { viewer, files, groups, state, item, change, loads } = setup(), text = Array.from({ length: 40 }, (_, i) => hunk(i + 10)).join("")
    files.set("test.ts", { kind: "diff", text })
    const listed: Record<string, string> = { "test.ts": "M", "other.ts": "A" }
    groups.push({ project: "api", author: "w3", files: listed })
    await viewer.open({ agent: "w3", view: "diff", path: "test.ts", hunk: 12 })
    expect(state().shown).toMatchObject({ groups: [{ author: "w3" }], item: { hunk: 12 } })
    viewer.position = () => ({ place: { group: 12, row: 0, px: 0 } })
    const before = loads()
    await change("test.ts", "w3", {}, false)
    await change("test.ts", "w3", { seq: 1 })
    await change("test.ts", "w3", { run_id: "other" })
    await change("test.ts", "w4")
    expect(loads()).toBe(before)
    files.set("test.ts", { kind: "diff", text: hunk(1) + text })
    await change("test.ts", "w3")
    expect([loads(), item().place, state().shown!.preview]).toEqual([before + 1, { group: 13, row: 0, px: 0 }, expect.objectContaining({ fresh: 0 })])
    // The file is gone, but the reader stays with it. An agent whose changes nobody could read is listed as well.
    files.delete("test.ts")
    groups.push({ project: "api", author: "w4", files: {}, notice: "Git took too long." })
    await change("test.ts", "w3")
    expect(state().shown).toMatchObject({ title: "test.ts", preview: { kind: "notice" }, groups: [{ author: "w3" }, { notice: "Git took too long." }] })
    groups.length = 0
    await viewer.open({ agent: "w8", view: "diff" })
    expect(state().shown).toMatchObject({ title: "w8 · Changes", preview: { text: "No changes yet" }, groups: [] })
    await viewer.open()
    await viewer.open({ view: "diff" })
    expect(state().shown).toMatchObject({ title: "Run · Changes", groups: [] })
    // A folder without Git has only a reason, which stands under its name.
    groups.push({ project: "notes", author: "lead", files: {}, notice: "No Git base for this checkout." })
    await viewer.open({ view: "diff" })
    expect(state().shown).toMatchObject({ title: "notes · Changes", preview: { text: "No Git base for this checkout." }, groups: [] })
  })

  test("A path from the list starts at the root, and one from the chat where the chat did", async () => {
    const { viewer, groups, bridge, state, item, change, loads } = setup(), sent = () => bridge.calls.at(-1)!.args["request"] as ViewRequest
    // The chat started in web/, and the root has a file of the same name.
    bridge.answers["view_load"] = ({ request: { path = "", rooted, view } }: { request: ViewRequest }) =>
      ({ kind: view === "diff" ? "diff" : "markdown", text: "", path: rooted ? path : "web/" + path, start: "web/", agent: "lead", reveal: true })
    groups.push({ project: "shop", author: "lead", files: { "a.md": "M", "web/a.md": "M" } })
    await viewer.open({ path: "a.md", view: "diff" })
    expect([item().path, sent().rooted]).toEqual(["web/a.md", undefined])
    await viewer.show("file")
    expect([item().path, sent()]).toEqual(["web/a.md", { run: "r", path: "web/a.md", rooted: true, agent: "lead", view: "file" }])
    // The daemon and the Orchestrator name it from the folder of the chat.
    let before = loads()
    await change("a.md")
    await viewer.suggest({ path: "a.md", view: "file" })
    expect([loads(), state().offer]).toEqual([before + 1, null])

    await viewer.show("diff", { path: "a.md", agent: "lead" })
    await viewer.show("file")
    await viewer.reveal(false)
    expect([item().path, sent()]).toEqual(["a.md", { run: "r", path: "a.md", rooted: true, agent: "lead", view: "file" }])
    before = loads()
    await change("a.md")
    await viewer.suggest({ path: "a.md", view: "file" })
    expect([loads(), state().offer?.label]).toEqual([before, "a.md"])

    // The first file of the list opens by itself, and a restart leads back to the same one.
    await viewer.open({ view: "diff" })
    expect([item().path, sent().rooted]).toEqual(["a.md", true])
    viewer.reset("r")
    await vi.waitFor(() => expect(state().shown).toBeTruthy())
    expect([item().path, sent().rooted]).toEqual(["a.md", true])
  })

  test("A folder goes to the file manager and leaves the viewer as it was", async () => {
    const { viewer, files, state, bridge, item } = setup()
    files.set("a.md", { kind: "markdown", text: "# A" })
    files.set("assets", { kind: "folder" })
    await viewer.open({ path: "a.md", agent: "w1" })
    await viewer.open({ path: "assets", agent: "w1" })
    expect(bridge.calls.at(-1)).toEqual({ name: "view_reveal", args: { request: { run: "r", agent: "w1", path: "assets", view: "file" }, browser: false } })
    expect([item().path, state().canBack, state().busy]).toEqual(["a.md", false, false])
    await viewer.show("file")
    await viewer.reveal(true)
    expect(bridge.calls.at(-1)!.args).toMatchObject({ browser: true, request: { path: "a.md", view: "file" } })
  })

  test("A suggestion opens by itself, but never over what the reader opened, reads or writes", async () => {
    const { viewer, files, state, settle, ui, item } = setup()
    for (const path of ["a.md", "b.md", "c.md"]) files.set(path, { kind: "markdown", text: path })
    await viewer.suggest({ path: "a.md", run: "other" })
    expect(state().open).toBe(false)
    ui.covered = true
    await viewer.suggest({ path: "a.md" })
    expect([state().open, state().offer!.label]).toEqual([false, "a.md"])
    ui.covered = false
    await viewer.suggest({ path: "a.md" })
    await viewer.suggest({ path: "b.md" })
    expect([item().path, state().offer, ui.focused]).toEqual(["b.md", null, 0])
    viewer.touch()
    await viewer.suggest({ path: "b.md" })
    expect(state().offer).toBeNull()
    await viewer.suggest({ path: "c.md" })
    expect([item().path, state().offer!.label]).toEqual(["b.md", "c.md"])
    await viewer.accept()
    expect([item().path, state().offer, ui.focused]).toEqual(["c.md", null, 1])
    // The reader opened this one.
    await viewer.suggest({ agent: "w2", view: "diff" })
    expect([item().path, state().offer!.label]).toEqual(["c.md", "w2 · Changes"])
    viewer.close()
    await settle()
    expect([state().open, state().offer, ui.closed]).toEqual([false, null, 1])
  })
})
