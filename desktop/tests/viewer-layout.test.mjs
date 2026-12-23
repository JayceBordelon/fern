import {describe, test} from "node:test"
import assert from "node:assert/strict"
import {readFileSync} from "node:fs"
import {createServer} from "node:http"
import {browser, chrome, limits, options} from "./chromium.mjs"

const ui = new URL("../ui/", import.meta.url)
const read = name => JSON.parse(readFileSync(new URL(name, ui)))
const csp = read("../src-tauri/tauri.conf.json").app.security.csp
const {tones, desktop} = read("../../cli/assets/palette.json")
const colors = {...Object.fromEntries(Object.entries(tones).map(([name, value]) => [name, value.hex])), ...desktop.colors}

async function setup({palette, limit}) {
  const {createViewer} = await import("./viewer.js")
  for (const [name, color] of Object.entries(palette)) document.documentElement.style.setProperty("--" + name, color)
  const $ = selector => document.querySelector(selector)
  const check = (value, message) => { if (!value) throw new Error(message) }
  async function waitFor(fn) {
    const start = Date.now()
    while (!fn()) {
      check(Date.now() - start < limit, "Timed out waiting for " + fn)
      await new Promise(resolve => setTimeout(resolve, 15))
    }
  }
  const calls = [], data = new Map(), groups = []
  async function invoke(name, params) {
    calls.push([name, params])
    if (name === "code_files") return groups
    if (name === "code_preview") return data.get(params.path)?.text || ""
    if (name === "view_reveal") return
    check(name === "view_load", name)
    const {agent, path} = params.request
    if (!data.has(path)) throw "File removed or outside this workspace."
    return {path, agent:agent || "lead", title:path.split("/").at(-1), reveal:true, ...await data.get(path)}
  }
  const viewer = createViewer($("#viewer"), {invoke, onState:({open, wide}) => {
    document.body.dataset.open = open
    document.body.dataset.wide = wide
  }})
  viewer.reset("r")
  $("#viewer-toggle").onclick = viewer.toggle
  window.fixture = {viewer, $, check, calls, data, groups, waitFor, pane:$(".viewer-document")}
}

async function page(t, width = 1024, height = 700) {
  const html = '<!doctype html><html><head><base href="' + ui.href + '">' +
    '<meta http-equiv="Content-Security-Policy" content="' + csp + '">' +
    ["base","chat","markdown","themes","viewer"].map(css => '<link rel="stylesheet" href="' + css + '.css">').join("") +
    '<style>main{flex:1} #viewer{width:360px} [data-wide=true] #viewer{width:calc(100% - 412px)}</style>' +
    '</head><body><main><button id="viewer-toggle">Viewer</button><button id="opener">File</button></main>' +
    '<section id="viewer" tabindex="-1" hidden></section></body></html>'
  const {evaluate, shot, send} = await browser(t, chrome, html, width, height, true)
  await evaluate("(" + setup + ")(" + JSON.stringify({palette:colors, limit:limits.wait}) + ")")
  return {run: (fn, arg) => evaluate("(" + fn + ")(" + JSON.stringify(arg) + ")"), shot, send}
}

describe("Viewer", {concurrency:4}, () => {

test("Source selection, long lines, late reads, restart, focus and narrow layout", options, async t => {
  const {run} = await page(t)
  await run(async () => {
    const {viewer, $, data, check, pane, waitFor} = fixture
    let resolve
    data.set("slow", new Promise(done => { resolve = done }))
    data.set("main.ts", {kind:"source", text:("  const value = 12\n").repeat(300) + "x".repeat(5000)})
    $("#opener").focus()
    const pending = viewer.open({path:"slow"})
    document.dispatchEvent(new CustomEvent("fern-view", {detail:{run:"r", path:"main.ts", line:140, endLine:144}}))
    await waitFor(() => $(".at-line"))
    resolve({kind:"source",text:"late"})
    await pending
    check($(".viewer-name").textContent === "main.ts", "stale result")
    check($(".at-line").offsetTop - pane.scrollTop < pane.clientHeight, "selection not visible")
    check($(".source-text").textContent.startsWith("  const"), "lost indentation")
    check($(".viewer-status").textContent === "Lines 140 to 144", "initial selection")
    check(pane.scrollWidth === pane.clientWidth && $("#viewer").scrollWidth === 360 - 1, "line overflow")
    check(getComputedStyle($(".source-line")).lineHeight === "24px", "narrow line height")
    $('[data-line="142"] .line-numbers').click()
    $('[data-line="149"] .line-numbers').dispatchEvent(new MouseEvent("click",{bubbles:true, shiftKey:true}))
    check($(".viewer-status").textContent === "Lines 142 to 149", "shift selection")
    const top = pane.scrollTop
    viewer.wide()
    check(document.body.dataset.wide === "true", "expand")
    viewer.wide()
    await viewer.reset("other")
    check($("#viewer").hidden, "new chat")
    await viewer.reset("r")
    check(pane.scrollTop === top && $(".viewer-status").textContent === "Lines 142 to 149", "restore")
    // If the app ends before this file is on screen, the next start leaves it closed.
    const source = data.get("main.ts"), reading = () => JSON.parse(localStorage.getItem("fern.viewer.v1.r")).reading
    data.set("main.ts", new Promise(done => { resolve = done }))
    const again = viewer.reset("r")
    check(reading(), "no mark while a file is read")
    resolve(source)
    await again
    check(!reading(), "a mark although the file is on screen")
    await viewer.open({path:"missing.ts"})
    check($(".code-notice") && $('[aria-label="Show in folder"],[aria-label="Reveal in Finder"]').hidden, "invalid destination")
    const back = $('[aria-label="Back"]')
    back.focus()
    back.click()
    await waitFor(() => $(".at-line"))
    check(back.disabled && $("#viewer").contains(document.activeElement), "lost focus at start of history")
    await viewer.open({path:"main.ts"})
    check($('[aria-label="Forward"]').disabled, "forward stack")
    const event = new KeyboardEvent("keydown", {key:"Escape", bubbles:true, cancelable:true})
    document.activeElement.dispatchEvent(event)
    check(event.defaultPrevented && $("#viewer").hidden && document.activeElement === $("#viewer-toggle"), "Escape or return focus")
    $("#opener").focus()
    await viewer.toggle()
    viewer.close()
    check(document.activeElement === $("#opener"), "opener")
  })
})

test("HTML is sandboxed and SVG stays an image with no script, bridge or network access", options, async t => {
  let requests = 0
  const server = createServer((request, response) => { requests++; response.end() })
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  t.after(() => server.close())
  const {run} = await page(t)
  await run(async remote => {
    const {viewer, $, check, data, waitFor, calls} = fixture
    let scripts = 0
    window.__TAURI__ = {core:{invoke:() => scripts++}}
    window.addEventListener("message", () => scripts++)
    const script = '<script>parent.postMessage("ran","*");parent.__TAURI__.core.invoke("unsafe")</script>'
    const html = '<h1>Report</h1>' + script + '<img src="' + remote + '" onerror="parent.postMessage(1,\\x27*\\x27)">' +
      '<meta http-equiv="refresh" content="0;url=' + remote + '"><style>body{background:url(' + remote + ')}</style>'
    data.set("report.html", {kind:"html",text:html})
    // A load event does not bubble, so catch it on the way down.
    const loaded = new Promise(resolve => fixture.pane.addEventListener("load", resolve, {capture:true, once:true}))
    await viewer.open({path:"report.html"})
    const frame = $("iframe")
    check(frame.getAttribute("sandbox") === "" && frame.srcdoc.includes("Report"), "invalid HTML viewer")
    check(frame.srcdoc.includes("default-src 'none'"), "missing frame CSP")
    await loaded
    check(!frame.contentDocument && !scripts, "accessed parent")
    check(!calls.some(([name]) => name === "view_reveal"), "opened automatically")
    $(".viewer-browser").click()
    check(calls.at(-1)[1].browser, "browser requires an explicit click")
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="960" height="1040">' + script + '<image href="' + remote + '"/></svg>'
    data.set("image.svg", {kind:"image",data:"data:image/svg+xml;base64," + btoa(svg)})
    await viewer.open({path:"image.svg"})
    await waitFor(() => $(".viewer-zoom"))
    const image = $("img")
    check(!scripts && image.naturalWidth === 960 && image.width < 360 && image.height < 700, "SVG fit or script")
    image.click()
    check(image.width === 960 && image.height === 1040 && $(".viewer-zoom").textContent === "Fit to window", "actual size")
    $(".viewer-zoom").click()
    check(image.width < 360 && image.height < 700, "restored fit")
  }, "http://127.0.0.1:" + server.address().port + "/image")
  assert.equal(requests, 0)
})

test("Live diffs stay on the visible hunk and preserve the current worktree on removal", options, async t => {
  const {run} = await page(t)
  await run(async () => {
    const {viewer, $, check, data, groups, waitFor, pane, calls} = fixture
    const hunk = i => "@@ -" + i + " +"+ i +" @@\n-old " + i + "\n+new " + i + "\n"
    const text = Array.from({length:40}, (_, i) => hunk(i + 10)).join("")
    data.set("test.ts", {kind:"diff",text})
    const files = {"test.ts":"M"}
    for (const i of Array.from({length:65}, (_, i) => i)) files["other" + i + ".txt"] = "A"
    groups.push({author:"w3", files})
    await viewer.open({agent:"w3", view:"diff", title:"Review", path:"test.ts", hunk:12})
    check($(".viewer-author").textContent.includes("Review"), "task")
    check(pane.clientHeight > 250 && $(".viewer-files").scrollHeight > $(".viewer-files").clientHeight, "file list not bounded")
    const at = () => [...document.querySelectorAll(".source-hunk")].find(node => node.offsetTop >= pane.scrollTop).innerText
    const before = at()
    check(before.includes("new 22"), "requested hunk")
    data.set("test.ts", {kind:"diff",text:hunk(1) + text})
    const file = {agent_id:"w3", path:"test.ts", run_id:"r", seq:1}
    const loads = () => calls.filter(([name]) => name === "view_load").length, loaded = loads()
    viewer.file(file, false)
    viewer.file(file, true)
    viewer.file({...file, seq:2, run_id:"other"}, true)
    // The viewer saves a scroll 120 ms later and loads a change after 100 ms, so a load would come first.
    localStorage.clear()
    pane.dispatchEvent(new Event("scroll"))
    await waitFor(() => localStorage.length)
    check(loads() === loaded, "replayed change")
    viewer.file({...file, seq:2}, true)
    await waitFor(() => $(".fresh"))
    check(before === at(), "visible hunk moved")
    data.delete("test.ts")
    delete files["test.ts"]
    viewer.file({...file, seq:3}, true)
    await waitFor(() => $(".viewer-document .code-notice"))
    check($(".viewer-name").textContent === "test.ts", "jumped to another file")
    // An agent whose changes nobody could read is in the list as well.
    groups.push({author:"w4", files:{}, notice:"Git took too long."})
    viewer.file({...file, seq:4}, true)
    const listed = () => $(".viewer-files").innerText.replace(/\s+/g, " ")
    await waitFor(() => listed().includes("w4"))
    check(/w4 Git took too long\.$/.test(listed()), listed())
    groups.length = 0
    await viewer.open({agent:"w8", view:"diff"})
    check($(".viewer-name").textContent.includes("w8") && $(".code-notice").textContent === "No changes yet", "empty state")
  })
})

test("Open on a timeline edit carries the visible hunk into the viewer and returns focus", options, async t => {
  const {run} = await page(t)
  await run(async () => {
    const {bindEdit} = await import("./edits.js")
    const {viewer, $, check, data, groups, waitFor, pane} = fixture
    await viewer.toggle()
    check($(".viewer-document .code-notice").textContent === "No changes yet", "empty toolbar open")
    viewer.close()
    const path = "timeline.ts"
    const hunks = Array.from({length:24}, (_, i) => "@@ -" + (i + 1) + " +" + (i + 1) + " @@\n-old\n+new " + i + "\n")
    data.set(path, {kind:"diff", text:hunks.join("")})
    groups.push({author:"lead", files:{[path]:"M"}})
    const node = document.createElement("details")
    $("main").append(node)
    bindEdit({node, item:{}}, {icon:"edit", target:path})
    node.open = true
    await waitFor(() => $(".edit-diff .source-hunk"))
    const scroll = $(".edit-diff .source-scroll")
    scroll.scrollTop = scroll.querySelectorAll(".source-hunk")[8].offsetTop
    const button = $(".source-open")
    button.focus()
    button.click()
    await waitFor(() => pane.querySelector(".source-hunk"))
    check($(".viewer-name").textContent === path, "wrong edit")
    check(pane.scrollTop === pane.querySelectorAll(".source-hunk")[8].offsetTop, "wrong hunk")
    viewer.close()
    check(document.activeElement === button, "lost inline opener")
  })
})

test("Markdown keeps relative links in the selected worktree and HTTPS in the confirmation flow", options, async t => {
  const {run} = await page(t)
  await run(async () => {
    const {viewer, $, check, data, waitFor, calls} = fixture
    const path = "guide/start.md"
    data.set(path, {kind:"markdown",text:"[Web](https://example.org) [Folder](assets) [File](a.rs#L8-L12)"})
    data.set("guide/assets", {kind:"folder"})
    data.set("guide/a.rs", {kind:"source",text:"  let a = 1\n".repeat(20)})
    let web
    document.addEventListener("fern-link", event => { web = event.detail.href })
    await viewer.open({run:"r",agent:"w1",path})
    const [external, folder, file] = document.querySelectorAll(".viewer-markdown .fern-link")
    external.click()
    check(web === "https://example.org", "bypassed web confirmation")
    folder.click()
    await waitFor(() => calls.at(-1)[0] === "view_reveal")
    check(!calls.at(-1)[1].browser && $(".viewer-markdown"), "folder changed the viewer")
    file.click()
    await waitFor(() => $(".at-line"))
    const request = calls.at(-1)[1].request
    check(request.agent === "w1" && request.path === "guide/a.rs", "lost worktree")
    check($(".viewer-status").textContent === "Lines 8 to 12", "lost link range")
    $('[aria-label="Back"]').click()
    await waitFor(() => $(".viewer-markdown"))
    check($('[aria-label="Back"]').disabled, "folder in history")
    data.set(path, {kind:"source",text:"# Source"})
    document.querySelectorAll(".viewer-mode")[1].click()
    await waitFor(() => $(".source-body"))
    check($(".source-text").textContent === "# Source", "source toggle")
  })
})

test("Long sources bring the requested lines into view and live edits retain selection", options, async t => {
  const {run} = await page(t)
  await run(async () => {
    const {viewer, $, check, data, pane, waitFor} = fixture
    const path = "path/" + "a".repeat(240) + ".rs"
    const text = "  let a = 1\n".repeat(12000)
    data.set(path, {kind:"source", text})
    await viewer.open({path,line:9700,endLine:9704})
    const top = pane.scrollTop
    check($(".at-line")?.dataset.line === "9700" && top > 100000, "long source window")
    check($(".viewer-bar").scrollWidth === $(".viewer-bar").clientWidth, "toolbar overflow")
    const selection = getSelection()
    selection.selectAllChildren($(".at-line .source-text"))
    data.set(path, {kind:"source",text:text.replace("let", "mut")})
    viewer.file({run_id:"r",agent_id:"lead",path,seq:1}, true)
    await waitFor(() => fixture.calls.length >= 2)
    await new Promise(resolve => requestAnimationFrame(resolve))
    check(top === pane.scrollTop && $(".viewer-status").textContent === "Lines 9700 to 9704", "range or scroll moved")
    check(selection.toString() === "  let a = 1", "native selection lost")
  })
})

// Everything the viewer can wrap, with the few things it cannot.
function longContent() {
  const {data, groups} = fixture
  const words = "wrap these words at the edge of the pane and never in the middle of one ".repeat(3).trim()
  const solid = "0123456789abcdef".repeat(12)
  const code = ["const short = 1", "\t\tif (deep) return \"" + words + "\"", "const hash = \"" + solid + "\"", "", "// " + words, "end()"]
  data.set("long.ts", {kind:"source", text:code.join("\n") + "\n"})
  data.set("long.diff.ts", {kind:"diff", text:"@@ -1,4 +1,5 @@ function " + words + "\n const kept = 1\n-\tconst before = \"" + words +
    "\"\n+\tconst after = \"" + words + "\"\n+const hash = \"" + solid + "\"\n end()\n\\ No newline at end of file\n"})
  groups.push({author:"lead", files:{"long.diff.ts":"M"}})
  data.set("long.md", {kind:"markdown", text:"Some text with `" + solid + "`.\n\n```ts\n" + code.join("\n") + "\n```\n"})
  data.set("tables.md", {kind:"markdown", text:"| Option | Description |\n| --- | --- |\n| `requirement` | " + words + " |\n| path | src/" + solid + ".rs |\n\n" +
    "|" + " Heading |".repeat(12) + "\n|" + " --- |".repeat(12) + "\n|" + " content |".repeat(12) + "\n"})
  data.set("long.html", {kind:"html", text:"<h1>Report</h1><pre>" + code.join("\n") + "</pre>" +
    "<style>@layer page { .keep { white-space:pre; overflow:auto } }</style><pre class=\"keep\">" + words + "</pre>"})
  return {code, words}
}

test("Files, diffs, Markdown and HTML wrap at every pane width in both themes", options, async t => {
  const {run, shot} = await page(t)
  await run(longContent)
  const widths = [300, 360, 800]
  for (const [name, request] of Object.entries({
    file:{path:"long.ts", line:2}, diff:{path:"long.diff.ts", view:"diff"}, markdown:{path:"long.md"}, tables:{path:"tables.md"}, html:{path:"long.html"}
  })) {
    await run(async request => { await fixture.viewer.open(request) }, request)
    for (const width of widths) {
      for (const theme of ["dark", "light"]) {
        await run(async ({width, theme}) => {
          document.documentElement.dataset.appearance = theme
          fixture.$("#viewer").style.width = width + "px"
          await new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve)))
        }, {width, theme})
        await shot("wrap-" + name + "-" + width + "-" + theme)
        await run(name => {
          const {pane, check, $} = fixture
          const all = selector => [...pane.querySelectorAll(selector)]
          check(pane.scrollWidth === pane.clientWidth, name + " scrolls sideways")
          const boxes = range => [...range.getClientRects()].filter(rect => rect.width)
          const rects = node => {
            const range = document.createRange()
            range.selectNodeContents(node)
            return boxes(range)
          }
          for (const row of all(".source-line")) {
            const text = rects(row.querySelector(".source-text"))
            if (!text.length) continue
            const gutter = row.querySelector(".line-numbers").getBoundingClientRect()
            check(text.every(rect => rect.left >= gutter.right && rect.right <= pane.getBoundingClientRect().right + 1), "text outside its column")
            for (const mark of row.querySelectorAll(".line-numbers > :not(:empty)")) {
              const [box] = rects(mark)
              check(!box || Math.abs(box.bottom - text[0].bottom) < 4, "number left the first row")
            }
            check(gutter.height === row.offsetHeight, "gutter does not fill the line")
          }
          // Words stay whole and only the unbroken string is split.
          for (const node of all(".source-text, .hunk-head, td, th, pre")) {
            const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT)
            while (walker.nextNode()) {
              for (const {0:word, index} of walker.currentNode.data.matchAll(/[a-z]{2,}/gi)) {
                if (word.length > 12) continue
                const range = document.createRange()
                range.setStart(walker.currentNode, index)
                range.setEnd(walker.currentNode, index + word.length)
                if (/[0-9]/.test(walker.currentNode.data[index - 1] + walker.currentNode.data[index + word.length])) continue
                check(boxes(range).length === 1, "split the word " + word)
              }
            }
          }
          if (name === "markdown") check($("pre").scrollWidth === $("pre").clientWidth, "code block scrolls")
          if (name === "tables") {
            const [text, wide] = all(".table-scroll")
            check(text.scrollWidth === text.clientWidth, "a table of text scrolls")
            check(wide.scrollWidth > wide.clientWidth, "twelve columns were squeezed")
          }
        }, name)
      }
    }
  }
  await run(async () => {
    const {viewer, $, check, pane, data} = fixture
    $("#viewer").style.width = "300px"
    for (const [path, selector] of [["long.ts", ".source-body"], ["long.md", ".codeblock code"]]) {
      await viewer.open({path, view:path === "long.ts" ? "file" : undefined})
      getSelection().selectAllChildren($(selector))
      // The browser leaves out blank rows. Every other line stays one line.
      const lines = text => text.split("\n").filter(Boolean).join("\n")
      check(lines(getSelection().toString()) === lines(data.get("long.ts").text), "copying " + path + " changed its lines")
    }
    await viewer.open({path:"long.html"})
    // The real frame is opaque, so read the same document in one that is not.
    const copy = document.createElement("iframe")
    copy.srcdoc = $(".viewer-frame").srcdoc
    copy.style.width = "300px"
    await new Promise(resolve => { copy.onload = resolve; pane.append(copy) })
    const [first, keep] = copy.contentDocument.querySelectorAll("pre")
    check(first.scrollWidth === first.clientWidth, "HTML pre scrolls")
    check(keep.scrollWidth > keep.clientWidth, "the page lost its own white-space")
  })
})

test("The inline timeline diff still scrolls sideways", options, async t => {
  const {run} = await page(t)
  await run(longContent)
  await run(async () => {
    const {createReader} = await import("./diff.js")
    const {check, data} = fixture
    const reader = createReader(async () => data.get("long.diff.ts").text)
    reader.node.style.width = "300px"
    document.querySelector("main").append(reader.node)
    await reader.show({path:"long.diff.ts"})
    const scroll = reader.node.querySelector(".source-scroll")
    check(scroll.scrollWidth > scroll.clientWidth, "the chat wrapped")
    check([...scroll.querySelectorAll(".source-line")].every(row => row.offsetHeight === 24), "the chat changed its line height")
  })
})

// Short lines, wrapped lines and wide glyphs, which no estimate gets right. One sits just above the end.
function mixedFile() {
  const {data, pane, check, $} = fixture
  const line = i => i % 11 === 0 ? "// " + ("line " + i + " wraps ").repeat(3 + i % 29) : i % 17 === 6 ? "漢字".repeat(20 + i % 90) :
    i % 13 === 0 ? "" : "  const value" + i + " = " + i
  const lines = Array.from({length:3000}, (_, i) => line(i + 1))
  data.set("mixed.ts", {kind:"source", text:lines.join("\n")})
  const frame = () => new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve)))
  const row = n => pane.querySelector('[data-line="' + n + '"]')
  const edge = () => pane.getBoundingClientRect().top + pane.clientTop
  // The line at the top edge and how far it has moved past that edge.
  function top() {
    const found = [...pane.querySelectorAll(".source-line")].find(row => row.getBoundingClientRect().bottom > edge())
    return [+found.dataset.line, edge() - found.getBoundingClientRect().top]
  }
  function filled() {
    const {left, top, height} = pane.getBoundingClientRect()
    for (let y = 12; y < height - 12; y += 30) {
      check(document.elementFromPoint(left + 60, top + y)?.closest(".source-line"), "blank at " + y + " of " + pane.scrollTop)
    }
  }
  const visible = n => {
    const {top, bottom} = row(n).getBoundingClientRect(), box = pane.getBoundingClientRect()
    return top >= box.top - 1 && bottom <= box.bottom + 1
  }
  const near = (a, b) => a[0] === b[0] && Math.abs(a[1] - b[1]) <= 1
  Object.assign(fixture, {lines, frame, row, top, filled, visible, near})
}

test("A large file with mixed line heights scrolls without jumps or gaps", options, async t => {
  const {run} = await page(t)
  await run(mixedFile)
  await run(async () => {
    const {viewer, check, pane, row, top, filled, frame, near, lines} = fixture
    await viewer.open({path:"mixed.ts"})
    check(pane.scrollWidth === pane.clientWidth, "a large file does not wrap")
    for (const step of [2600, -2600]) {
      while (true) {
        const [line] = top(), before = row(line).getBoundingClientRect().bottom, at = pane.scrollTop
        pane.scrollTop += step
        // The browser clamps the last step.
        const moved = pane.scrollTop - at
        await frame()
        filled()
        check(row(line), "dropped a line next to the viewport")
        const jump = row(line).getBoundingClientRect().bottom + moved - before
        // At either end the estimates become exact and the content meets the edge.
        if (moved === step) check(Math.abs(jump) <= 1, "jumped " + jump + " px at line " + line)
        else break
      }
      check(pane.querySelectorAll(".source-line").length < 2500, "drew the whole file")
      if (step > 0) {
        check(row(3000) && fixture.visible(3000), "did not reach the end")
      } else check(top()[0] === 1 && pane.scrollTop <= 10, "did not reach the start")
    }
    // End, Home and dragging the scrollbar land on lines that were never drawn, so forget the walk.
    await viewer.open({path:"mixed.ts"})
    pane.scrollTop = pane.scrollHeight
    await frame()
    await frame()
    filled()
    check(fixture.visible(3000), "End stopped short")
    for (const part of [.7, .2, .5]) {
      pane.scrollTop = pane.scrollHeight * part
      await frame()
      filled()
      check(Math.abs(top()[0] / lines.length - part) < .05, "scrollbar landed on line " + top()[0])
    }
    // Every drawn line has the height that the padding around it assumes.
    const expected = pane.scrollHeight
    pane.scrollTop = 0
    await frame()
    check(pane.scrollTop === 0 && row(1) && expected > lines.length * 20, "Home")
  })
})

test("A large file keeps its place through links, marks, keys, resizes, history and live edits", options, async t => {
  const {run} = await page(t)
  await run(mixedFile)
  await run(async () => {
    const {viewer, $, check, data, pane, row, top, filled, frame, near, visible, waitFor, lines} = fixture
    const same = (place, what) => {
      check(near(top(), place), what + " moved from " + place + " to " + top())
      filled()
    }
    for (const [line, endLine] of [[2985, 2992], [1501, 1504], [3000, 3000], [12, 14]]) {
      await viewer.open({path:"mixed.ts", line, endLine})
      await frame()
      filled()
      for (let n = line; n <= endLine; n++) check(visible(n) && row(n).matches(".at-line"), "line " + n + " is not in view")
    }
    await viewer.open({path:"mixed.ts", line:1600})
    await frame()
    let place = top()
    // Marking a line changes the padding of a narrow pane.
    const target = place[0] + 6
    row(target).querySelector(".line-numbers").click()
    await frame()
    same(place, "marking")
    row(target).querySelector(".line-numbers").focus({preventScroll:true})
    // Walk past the last line that is drawn now, so the viewer has to draw more on the way.
    const steps = +pane.querySelector(".source-line:last-child").dataset.line - target + 1
    check(steps > 100 && target + steps < lines.length, "nothing left to draw after " + steps + " lines")
    for (let i = 0; i < steps; i++) {
      document.activeElement.dispatchEvent(new KeyboardEvent("keydown", {key:"ArrowDown", bubbles:true, cancelable:true}))
      if (i % 20 === 0) await frame()
    }
    await frame()
    check($(".viewer-status").textContent === "Line " + (target + steps), "the keyboard stopped at " + $(".viewer-status").textContent)
    check(document.activeElement.parentElement === row(target + steps) && visible(target + steps), "the keyboard lost its line")

    pane.scrollTop += 137
    await frame()
    place = top()
    for (const width of [300, 520, 800, 360]) {
      $("#viewer").style.width = width + "px"
      await frame()
      await frame()
      check(top()[0] === place[0], "resizing to " + width + " moved to line " + top()[0])
      filled()
    }
    same(place, "resizing back")

    await viewer.open({path:"missing.ts"})
    $('[aria-label="Back"]').click()
    await waitFor(() => $(".source-line"))
    same(place, "going back")
    $("#viewer").style.width = "700px"
    await frame()
    await viewer.reset("other")
    $("#viewer").style.width = "300px"
    await viewer.reset("r")
    check(top()[0] === place[0], "restoring at another width moved to line " + top()[0])
    $("#viewer").style.width = "360px"
    await frame()
    await frame()
    same(place, "restoring")

    // A selection survives a refresh and the redraws that scrolling causes.
    const text = n => row(n).querySelector(".source-text"), selection = getSelection()
    const from = place[0] + 2, to = from + 3
    selection.setBaseAndExtent(text(from), 0, text(to), text(to).childNodes.length)
    const chosen = selection.toString()
    check(chosen === lines.slice(from - 1, to).join("\n"), "copying added line breaks")
    data.set("mixed.ts", {kind:"source", text:[lines[0] + " edited", ...lines.slice(1)].join("\n")})
    const calls = fixture.calls.length
    viewer.file({run_id:"r", agent_id:"lead", path:"mixed.ts", seq:1}, true)
    await waitFor(() => fixture.calls.length > calls)
    await frame()
    same(place, "a live edit")
    check(selection.toString() === chosen, "a live edit lost the selection")
    row(from).querySelector(".line-numbers").focus({preventScroll:true})
    for (let i = 0; i < 25; i++) {
      pane.scrollTop -= 900
      await frame()
    }
    check(pane.contains(document.activeElement), "scrolling away lost the keyboard")
    check(selection.toString() === chosen, "scrolling away lost the selection")
  })
})

test("Diffs and Markdown keep the same text in view when the pane changes width", options, async t => {
  const {run} = await page(t)
  await run(async () => {
    const {viewer, $, check, data, groups, pane, waitFor} = fixture
    const frame = () => new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve)))
    const long = i => ("change " + i + " ").repeat(1 + i % 40).trim()
    data.set("a.ts", {kind:"diff", text:Array.from({length:60}, (_, i) =>
      "@@ -" + (i * 9 + 1) + ",2 +" + (i * 9 + 1) + ",2 @@\n kept\n-old " + long(i) + "\n+new " + long(i) + "\n").join("")})
    groups.push({author:"lead", files:{"a.ts":"M"}})
    data.set("a.md", {kind:"markdown", text:Array.from({length:90}, (_, i) => "Paragraph " + i + " " + long(i)).join("\n\n")})
    for (const [request, selector] of [[{path:"a.ts", view:"diff"}, ".source-line"], [{path:"a.md"}, ".viewer-markdown > p"]]) {
      await viewer.open(request)
      const first = () => [...pane.querySelectorAll(selector)].find(node => node.getBoundingClientRect().bottom > pane.getBoundingClientRect().top + 1).textContent
      pane.scrollTop = pane.scrollHeight / 2
      await frame()
      const text = first(), top = pane.scrollTop
      for (const width of [300, 800]) {
        $("#viewer").style.width = width + "px"
        await frame()
        await frame()
        check(first() === text, request.path + " moved at " + width)
        // Reopen at a width other than the one that was saved.
        await viewer.reset("other")
        $("#viewer").style.width = "450px"
        await viewer.reset("r")
        await waitFor(() => pane.querySelector(selector))
        check(first() === text, request.path + " was restored elsewhere")
      }
      $("#viewer").style.width = "360px"
      await frame()
      await frame()
      check(Math.abs(pane.scrollTop - top) <= 1, request.path + " drifted")
    }
  })
})

test("One line of two MiB opens, scrolls and resizes without a freeze", options, async t => {
  const {run} = await page(t)
  await run(async () => {
    const {viewer, $, check, data, pane} = fixture
    const frame = () => new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve)))
    // What the browser alone needs to wrap the text at both widths.
    const wrap = text => {
      const plain = document.createElement("pre")
      plain.style.cssText = "position:absolute; white-space:pre-wrap; overflow-wrap:anywhere"
      plain.textContent = text
      document.body.append(plain)
      const start = performance.now()
      for (const width of ["700px", "360px"]) {
        plain.style.width = width
        plain.offsetHeight
      }
      plain.remove()
      return performance.now() - start
    }
    const texts = ["x".repeat(2 ** 21), "function f(a,b){return a+b} ".repeat(2 ** 21 / 28)]
    for (const [n, text] of texts.entries()) {
      const measure = async path => {
        data.set(path, {kind:"source", text})
        const alone = wrap(text)
        const start = performance.now()
        await viewer.open({path})
        check(pane.scrollWidth === pane.clientWidth && pane.scrollHeight > 500000, "did not wrap")
        pane.scrollTop = pane.scrollHeight / 2
        await frame()
        const part = pane.scrollTop / pane.scrollHeight
        $("#viewer").style.width = "700px"
        await frame()
        await frame()
        check(Math.abs(pane.scrollTop / pane.scrollHeight - part) < .001, "lost the place within the line")
        $("#viewer").style.width = "360px"
        return (performance.now() - start) / alone
      }
      // The viewer takes up to twice as long as the browser alone. Other work on the machine can slow one try
      // down, but a freeze slows down all of them.
      const tries = []
      while (tries.length < 3 && !(tries.at(-1) < 4)) tries.push(await measure("min" + n + tries.length + ".js"))
      check(tries.at(-1) < 4, "froze: " + tries.map(x => x.toFixed(1)).join(", ") + " times as long as the browser alone")
    }
  })
})

const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="

test("Each file type gets a preview, and a damaged one gets a card", options, async t => {
  const {run, shot} = await page(t)
  const font = readFileSync(new URL("../node_modules/temml/dist/Temml.woff2", import.meta.url)).toString("base64")
  await run(async ({font, pixel}) => {
    const {viewer, $, check, data, waitFor, pane} = fixture
    const status = () => $(".viewer-status").textContent
    const card = {type:"PNG image", size:15, hex:btoa("\x89PNG\0<b>hi</b>")}
    const all = selector => [...pane.querySelectorAll(selector)]
    let ran = 0
    window.addEventListener("message", () => ran++)

    data.set("a.csv", {kind:"table", text:"Name,Units\n<b>Ada</b>,12\nBo,\n", size:30})
    await viewer.open({path:"a.csv"})
    check(all("tbody tr").length === 2 && $("td").textContent === "<b>Ada</b>" && $("td.number").textContent === "12", "table")
    check(status() === "2 rows × 2 columns", status())
    data.set("big.csv", {kind:"table", text:"a,b,c\n".repeat(40000), size:240000})
    await viewer.open({path:"big.csv"})
    check(all("tr").length === 2000 && status().startsWith("First 1,999 rows of 39,999 rows"), status())
    data.set("a.xlsx", {kind:"table", rows:[["Item"],["Ink","4"]], total:2, size:9})
    await viewer.open({path:"a.xlsx"})
    check(all("th")[2].textContent === "" && all("td")[1].textContent === "4" && !all(".viewer-mode").length, "workbook")

    const script = '<img src=x onerror="parent.postMessage(1,\'*\')"><script>parent.postMessage(1,"*")</' + 'script>'
    data.set("a.ipynb", {kind:"notebook", size:9, text:JSON.stringify({metadata:{kernelspec:{language:"python"}}, cells:[
      {cell_type:"markdown", source:["# Title\n", script]},
      {cell_type:"code", execution_count:7, source:"import os", outputs:[
        {output_type:"stream", text:[script]}, {output_type:"display_data", data:{"image/png":pixel}},
        {output_type:"display_data", data:{"image/png":'x" onerror="1'}}, {output_type:"execute_result", data:{"text/html":script}},
        {output_type:"error", ename:"E", evalue:"bad", traceback:["\x1b[31mE\x1b[0m: bad"]}, null]}, null]})})
    await viewer.open({path:"a.ipynb"})
    check($("h1").textContent === "Title" && $(".notebook-code .tok-keyword").textContent === "import" && $(".notebook-count").textContent === "[7]", "notebook")
    check(all("img").length === 1 && $(".failed pre").textContent === "E: bad\n", "notebook output")
    check($(".notebook-output pre").textContent.includes("<script>") && $(".notebook-note"), "notebook markup")
    data.set("bad.ipynb", {kind:"notebook", text:"{", size:1})
    await viewer.open({path:"bad.ipynb"})
    check($(".code-notice").textContent.includes("damaged"), "damaged notebook")

    data.set("min.json", {kind:"json", text:JSON.stringify({id:1, list:Array(200).fill("item")}), size:1600})
    await viewer.open({path:"min.json"})
    check($('[data-line="2"]').textContent.includes('"id": 1') && status().endsWith("formatted"), "formatted JSON")
    check(all(".tok-key").length && $(".viewer-mode").textContent === "Render", "JSON view")
    data.set("short.json", {kind:"json", text:'{\n"id":1\n}', size:12})
    await viewer.open({path:"short.json"})
    check($(".viewer-mode").textContent === "Diff" && $('[aria-pressed="true"].viewer-mode').textContent === "File", "short JSON")

    data.set("a.zip", {kind:"archive", entries:[["src/",0],["src/<i>.rs",1200]], total:5000, partial:true, size:4000})
    await viewer.open({path:"a.zip"})
    check(all("li")[1].textContent === "src/<i>.rs1.2 KB" && status() === "First 2 of 5,000 items · 4 KB", status())
    data.set("a.docx", {kind:"document", text:"One\n<b>Two</b>", size:9})
    await viewer.open({path:"a.docx"})
    check(all("p")[1].textContent === "<b>Two</b>" && status() === "Text only", "document")
    data.set("cut.docx", {kind:"document", text:"One\nTwo", clipped:true, size:9})
    await viewer.open({path:"cut.docx"})
    check(status() === "Text only · first 7 bytes", status())

    data.set("a.woff2", {...card, kind:"font", data:"data:font/woff2;base64," + font})
    await viewer.open({path:"a.woff2"})
    await waitFor(() => $(".viewer-font"))
    check(document.fonts.size === 1, "font")
    for (const [path, kind, mime] of [["bad.woff2","font","font/woff2"],["bad.png","image","image/png"],["bad.mp3","audio","audio/mpeg"],["bad.mp4","video","video/mp4"]]) {
      data.set(path, {...card, kind, data:"data:" + mime + ";base64,AAAA"})
      await viewer.open({path})
      await waitFor(() => $(".viewer-card"))
      check($(".viewer-card pre").textContent.includes("89 50 4e 47") && $(".viewer-card p"), path)
    }
    check(document.fonts.size === 0, "font stayed behind")
    data.set("a.pdf", {...card, kind:"pdf", data:"data:application/pdf;base64,AAAA"})
    await viewer.open({path:"a.pdf"})
    check($("iframe").src.startsWith("data:application/pdf;base64,"), "PDF")
    data.set("a.bin", {...card, kind:"binary", type:"ELF executable", notice:"Too large to preview.", size:37e6})
    await viewer.open({path:"a.bin"})
    check($(".viewer-card").textContent.includes("ELF executable37 MBToo large") && !$(".viewer-card b"), "binary")
    data.set("cut.log", {kind:"source", text:"INFO one\n", clipped:true, encoding:"Latin-1", size:37e6})
    await viewer.open({path:"cut.log"})
    check(status() === "1 line · Latin-1 · first 9 bytes of 37 MB", status())
    check(!ran, "a preview ran a script")
  }, {font, pixel:PIXEL})
  await shot("preview-cut")
})

test("A sound plays from its own bytes under the window policy", options, async t => {
  const {run} = await page(t)
  await run(async () => {
    const {viewer, data, $, waitFor, check} = fixture
    const samples = 8000, bytes = new Uint8Array(44 + samples), view = new DataView(bytes.buffer)
    const text = (at, value) => [...value].forEach((c, i) => { bytes[at + i] = c.charCodeAt(0) })
    text(0, "RIFF"); view.setUint32(4, 36 + samples, true); text(8, "WAVEfmt "); view.setUint32(16, 16, true)
    view.setUint16(20, 1, true); view.setUint16(22, 1, true); view.setUint32(24, 8000, true); view.setUint32(28, 8000, true)
    view.setUint16(32, 1, true); view.setUint16(34, 8, true); text(36, "data"); view.setUint32(40, samples, true)
    data.set("a.wav", {kind:"audio", type:"WAV audio", size:bytes.length, data:"data:audio/wav;base64," + btoa(String.fromCharCode(...bytes))})
    await viewer.open({path:"a.wav"})
    await waitFor(() => $(".viewer-status").textContent === "WAV · 0:01")
    check($("audio").controls && $("audio").paused, "played by itself")
  })
})

test("The Orchestrator opens files without taking over what the user reads or types", options, async t => {
  const {run, shot} = await page(t)
  await run(async () => {
    const {viewer, $, check, data, waitFor} = fixture
    const name = () => $(".viewer-name").textContent, bar = $(".viewer-offer")
    const show = detail => document.dispatchEvent(new CustomEvent("fern-view", {detail:{run:"r", from:"lead", ...detail}}))
    for (const path of ["one.rs","two.rs","mine.rs"]) data.set(path, {kind:"source", text:"fn main() {}\n".repeat(90)})
    const field = document.createElement("textarea")
    $("main").append(field)
    field.value = "Half a message"
    field.focus()
    show({path:"one.rs"})
    await waitFor(() => name() === "one.rs")
    check(document.activeElement === field && bar.hidden, "took the keyboard")
    show({path:"two.rs"})
    await waitFor(() => name() === "two.rs")
    await viewer.open({path:"mine.rs"})
    show({path:"one.rs"})
    check(name() === "mine.rs" && bar.textContent.includes("one.rs") && !bar.hidden, "replaced the user's file")
    show({path:"mine.rs"})
    check(bar.textContent.includes("one.rs"), "offered the open file")
  })
  await shot("offer")
  await run(async () => {
    const {viewer, $, check, waitFor, pane} = fixture
    const name = () => $(".viewer-name").textContent, bar = $(".viewer-offer")
    const show = path => document.dispatchEvent(new CustomEvent("fern-view", {detail:{run:"r", from:"lead", path}}))
    $(".viewer-accept").click()
    await waitFor(() => name() === "one.rs")
    check(bar.hidden, "offer stayed")
    // Its own file gives way until the user starts to read it.
    show("two.rs")
    await waitFor(() => name() === "two.rs")
    pane.dispatchEvent(new WheelEvent("wheel", {bubbles:true}))
    show("one.rs")
    check(name() === "two.rs" && !bar.hidden, "moved while reading")
    $('[aria-label="Not now"]').click()
    check(bar.hidden && name() === "two.rs" && document.activeElement === pane, "dismiss")
    show("one.rs")
    viewer.close()
    check($("#viewer").hidden && bar.hidden, "close keeps the offer")
  })
  const narrow = await page(t, 700)
  await narrow.run(async () => {
    const {viewer, $, check, data, waitFor} = fixture
    data.set("one.rs", {kind:"source", text:"fn main() {}"})
    const field = document.createElement("textarea")
    $("main").append(field)
    field.value = "Half a message"
    field.focus()
    document.dispatchEvent(new CustomEvent("fern-view", {detail:{run:"r", from:"lead", path:"one.rs"}}))
    check($("#viewer").hidden, "covered the message")
    viewer.toggle()
    await waitFor(() => $(".viewer-name").textContent === "one.rs")
  })
})

test("Colors in the middle of a long file follow the lines above", options, async t => {
  const {run} = await page(t)
  await run(async () => {
    const {viewer, $, check, data} = fixture
    data.set("long.py", {kind:"source", text:'text = """\n' + "import this\n".repeat(5000) + '"""\n' + "import os\n".repeat(3000)})
    await viewer.open({path:"long.py", line:4000})
    check($(".at-line .source-text > span > span").className === "tok-string", "lost the open string")
    await viewer.open({path:"long.py", line:7000})
    check($(".at-line .source-text > span > span").className === "tok-keyword", "string ran on")
  })
})

})
