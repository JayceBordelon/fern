import {test} from "node:test"
import assert from "node:assert/strict"
import {readFileSync} from "node:fs"
import {createServer} from "node:http"
import {browser, findChromium} from "./chromium.mjs"

const chrome = findChromium()
const options = {timeout:60000, skip:chrome ? false : "Set CHROME_BIN to exercise the viewer in Chromium."}
const ui = new URL("../ui/", import.meta.url)
const read = name => JSON.parse(readFileSync(new URL(name, ui)))
const csp = read("../src-tauri/tauri.conf.json").app.security.csp
const {tones, desktop} = read("../../cli/assets/palette.json")
const colors = {...Object.fromEntries(Object.entries(tones).map(([name, value]) => [name, value.hex])), ...desktop.colors}

async function setup(palette) {
  const {createViewer} = await import("./viewer.js")
  for (const [name, color] of Object.entries(palette)) document.documentElement.style.setProperty("--" + name, color)
  const $ = selector => document.querySelector(selector)
  const check = (value, message) => { if (!value) throw new Error(message) }
  async function waitFor(fn) {
    const start = Date.now()
    while (!fn()) {
      check(Date.now() - start < 5000, "Timed out waiting for " + fn)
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
  const {evaluate, shot} = await browser(t, chrome, html, width, height, true)
  await evaluate("(" + setup + ")(" + JSON.stringify(colors) + ")")
  return {run: (fn, arg) => evaluate("(" + fn + ")(" + JSON.stringify(arg) + ")"), shot}
}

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
    check(pane.scrollWidth > pane.clientWidth && $("#viewer").scrollWidth === 360 - 1, "line overflow")
    check(getComputedStyle($(".source-line")).lineHeight === "20px", "narrow line height")
    pane.scrollLeft = 120
    check($(".line-numbers").getBoundingClientRect().left === pane.getBoundingClientRect().left, "gutter moved")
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
    check(pane.scrollTop === top && pane.scrollLeft === 120 && $(".viewer-status").textContent === "Lines 142 to 149", "restore")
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
    await viewer.open({path:"report.html"})
    const frame = $("iframe")
    check(frame.getAttribute("sandbox") === "" && frame.srcdoc.includes("Report"), "invalid HTML viewer")
    check(frame.srcdoc.includes("default-src 'none'"), "missing frame CSP")
    await new Promise(resolve => setTimeout(resolve, 250))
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
    const {viewer, $, check, data, groups, waitFor, pane} = fixture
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
    viewer.file(file, false)
    viewer.file(file, true)
    viewer.file({...file, seq:2, run_id:"other"}, true)
    await new Promise(resolve => setTimeout(resolve, 180))
    check(!$(".fresh"), "replayed change")
    viewer.file({...file, seq:2}, true)
    await waitFor(() => $(".fresh"))
    check(before === at(), "visible hunk moved")
    data.delete("test.ts")
    delete files["test.ts"]
    viewer.file({...file, seq:3}, true)
    await waitFor(() => $(".viewer-document .code-notice"))
    check($(".viewer-name").textContent === "test.ts", "jumped to another file")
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
    await viewer.open({run:"r",key:25,agent:"w1",path})
    const [external, folder, file] = document.querySelectorAll(".viewer-markdown .fern-link")
    external.click()
    check(web === "https://example.org", "bypassed web confirmation")
    folder.click()
    await waitFor(() => calls.at(-1)[0] === "view_reveal")
    check(!calls.at(-1)[1].browser && $(".viewer-markdown"), "folder changed the viewer")
    file.click()
    await waitFor(() => $(".at-line"))
    const request = calls.at(-1)[1].request
    check(request.agent === "w1" && request.path === "guide/a.rs" && request.key === 25, "lost worktree or key")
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
