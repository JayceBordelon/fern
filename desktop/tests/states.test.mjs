import assert from "node:assert/strict"
import {describe,test} from "node:test"
import {chrome,desktop} from "./sidebar-page.mjs"
import {scenes} from "./state-scenes.mjs"
import {probe} from "./state-probe.mjs"

const options = {skip:chrome ? false : "Set CHROME_BIN to run Chromium",timeout:60000}
export const forced = {normal:[],hover:["hover"],pressed:["hover","active"],focus:["focus","focus-visible"],
  both:["hover","focus","focus-visible"]}

export async function walk(page,visit) {
  const {evaluate,send} = page
  await send("DOM.enable")
  await send("CSS.enable")
  await evaluate(probe)
  for (const [scene,enter] of Object.entries(scenes)) {
    await evaluate("("+(/^(?:async )?(?:\(|function)/.test(enter) ? enter : (""+enter).replace(/^(async )?/,"$1function "))+")()")
    await evaluate("frame()")
    const controls = await evaluate("probe.mark()")
    const nodes = [], seek = node => {
      const at = node.attributes?.indexOf("data-probe") ?? -1
      if (at >= 0) nodes[node.attributes[at+1]] = node
      node.children?.forEach(seek)
    }
    // The names, roles and states that a screen reader gets.
    seek((await send("DOM.getDocument",{depth:-1})).root)
    const force = names => Promise.all(nodes.map(({nodeId}) => send("CSS.forcePseudoState",{nodeId,forcedPseudoClasses:names})))
    await visit({scene,controls,nodes,force})
  }
}

// What a screen reader gets for each control: a name, a role and every state the page draws.
async function spoken({send},controls,nodes) {
  const {nodes:tree} = await send("Accessibility.getFullAXTree")
  const heard = new Map(tree.map(node => [node.backendDOMNodeId,node]))
  return controls.flatMap(({name,kind,off,on},i) => {
    const node = heard.get(nodes[i].backendNodeId), add = (rule,what) => ({rule,name,what})
    if (kind === "choice" && nodes[i].localName === "label") return []
    if (!node || node.ignored) return [add("role","hidden from screen readers")]
    const has = Object.fromEntries((node.properties || []).map(({name,value}) => [name,value.value]))
    const states = ["checked","selected","expanded","pressed"].map(key => String(has[key]))
    return [
      ...node.name?.value ? [] : [add("name","none")],
      ...["generic","none",undefined].includes(node.role?.value) ? [add("role","none")] : [],
      ...off && !has.disabled ? [add("state","disabled is not exposed")] : [],
      ...on && !states.includes("true") ? [add("state","chosen, open or on is not exposed")] : []
    ]
  })
}

if (process.env.NODE_TEST_CONTEXT) describe("Interaction states",{concurrency:4},() => {
  for (const theme of ["dark","light"]) {
    for (const [size,width,height,scale,contrast] of [["wide",1440,900,1,"no-preference"],["at 200% with more contrast",580,400,2,"more"]]) {
      test("Every control in every state, "+theme+" "+size,options,async t => {
        const page = await desktop(t,width,height), {evaluate,send} = page
        const problems = new Map(), kinds = new Set()
        const still = [{name:"prefers-reduced-motion",value:"reduce"},{name:"prefers-contrast",value:contrast}]
        let count = 0
        await send("Emulation.setDeviceMetricsOverride",{width,height,deviceScaleFactor:scale,mobile:false})
        await send("Emulation.setEmulatedMedia",{features:still})
        await evaluate('localStorage.setItem("fern.appearance.v1","'+theme+'");document.documentElement.dataset.appearance="'+theme+'"')
        await walk(page,async ({scene,controls,nodes,force}) => {
          const add = list => {
            for (const {rule,name,what,value} of list) {
              const key = [rule,name,what,value ?? ""].join(" | ")
              if (!problems.has(key)) problems.set(key,scene)
            }
          }
          for (const [state,names] of Object.entries(forced)) {
            await force(names)
            add((await evaluate("probe.read("+JSON.stringify(state)+")")).map(row => ({...row,name:row.name+" ["+state+"]"})))
            count += controls.length
          }
          await force([])
          add(await evaluate("probe.page()"))
          add(await spoken(page,controls,nodes))
          add(await evaluate("probe.motion(true)"))
          // Read the transitions a person without reduced motion gets.
          await send("Emulation.setEmulatedMedia",{features:[]})
          add(await evaluate("probe.motion()"))
          await send("Emulation.setEmulatedMedia",{features:still})
          // Real focus comes last because it closes a menu.
          add(await evaluate("probe.read('reach')"))
          for (const {name} of controls) kinds.add(name)
        })
        assert.deepEqual(await evaluate("errors"),[])
        t.diagnostic(kinds.size+" controls, "+count+" states")
        assert.equal(problems.size,0,"\n"+Array.from(problems,([text,scene]) => scene+": "+text).join("\n"))
      })
    }
  }

  test("The same kind of button answers the pointer the same way in every part of the window",options,async t => {
    const page = await desktop(t,1440,900)
    await page.send("DOM.enable")
    await page.send("CSS.enable")
    await page.evaluate("begin().then(() => { $('viewer-toggle').click(); $('recents').disabled = $('compose').disabled = false; return frame() })")
    const {root} = await page.send("DOM.getDocument",{depth:-1})
    const buttons = ["#recents","#compose","#settings","#viewer-toggle","#sidebar-toggle",".viewer-bar [aria-label='Close viewer']"]
    for (const state of ["hover","active"]) {
      const looks = []
      for (const selector of buttons) {
        const {nodeId} = await page.send("DOM.querySelector",{nodeId:root.nodeId,selector})
        await page.send("CSS.forcePseudoState",{nodeId,forcedPseudoClasses:["hover",state]})
        looks.push(await page.evaluate("(({color,backgroundColor}) => color+' on '+backgroundColor)(getComputedStyle(document.querySelector("+JSON.stringify(selector)+")))"))
      }
      assert.deepEqual(looks,buttons.map(() => looks[0]),state)
    }
  })

  test("The Orchestrator row answers the pointer like any other row and never shows what scrolls under it",options,async t => {
    const {evaluate,send} = await desktop(t,1440,900)
    await send("DOM.enable")
    await send("CSS.enable")
    await evaluate("begin().then(() => { agent(1,{}); task(1,{state:'in_progress',claimed_by:'w1',title:'Draw'}); return frame() })")
    const {root} = await send("DOM.getDocument",{depth:-1})
    const rows = {lead:"#tree [data-key=lead]",other:"#tree .node:not([data-key=lead])"}
    // The color a person sees, and whether the row's own fill is solid.
    const seen = selector => evaluate(`(node => {
      const canvas = document.createElement("canvas").getContext("2d",{willReadFrequently:true}), fills = []
      for (let part = node; part; part = part.parentElement) fills.unshift(getComputedStyle(part).backgroundColor)
      const paint = list => {
        canvas.clearRect(0,0,1,1)
        for (const fill of list) { canvas.fillStyle = fill; canvas.fillRect(0,0,1,1) }
        return Array.from(canvas.getImageData(0,0,1,1).data)
      }
      return {color:paint(fills).slice(0,3),solid:paint(fills.slice(-1))[3] === 255}
    })(document.querySelector(${JSON.stringify(selector)}))`)
    const far = (a,b) => Math.max(...a.map((value,i) => Math.abs(value-b[i])))
    for (const theme of ["dark","light"]) {
      await evaluate('document.documentElement.dataset.appearance="'+theme+'"')
      for (const chosen of [false,true]) {
        const looks = {}
        for (const [name,selector] of Object.entries(rows)) {
          await evaluate("document.querySelector("+JSON.stringify(selector)+").classList.toggle('chosen',"+chosen+")")
          const {nodeId} = await send("DOM.querySelector",{nodeId:root.nodeId,selector})
          for (const [state,forced] of Object.entries({rest:[],hover:["hover"],pressed:["hover","active"]})) {
            await send("CSS.forcePseudoState",{nodeId,forcedPseudoClasses:forced})
            looks[name+" "+state] = await seen(selector)
          }
          await send("CSS.forcePseudoState",{nodeId,forcedPseudoClasses:[]})
        }
        const where = theme+(chosen ? " chosen" : "")
        for (const state of ["rest","hover","pressed"]) assert.ok(looks["lead "+state].solid,where+" "+state+" is see-through")
        for (const state of ["hover","pressed"])
          assert.ok(far(looks["lead "+state].color,looks["other "+state].color) <= 2,where+" "+state+": "+looks["lead "+state].color+" and "+looks["other "+state].color)
        assert.ok(far(looks["lead rest"].color,looks["lead hover"].color) >= far(looks["other rest"].color,looks["other hover"].color)-2,where+" hover is fainter")
      }
    }
  })

  test("Tab reaches every control once in page order and stays inside a dialog",options,async t => {
    const {evaluate,send} = await desktop(t,1440,900)
    await evaluate("begin().then(() => { task(1,{state:'in_progress'}); $('viewer-toggle').click(); return frame() })")
    const press = type => send("Input.dispatchKeyEvent",{type,key:"Tab",code:"Tab",windowsVirtualKeyCode:9})
    async function tabs(root) {
      await evaluate(`window.reached = []; window.expected = Array.from(${root}.querySelectorAll("button,input,textarea,summary,[tabindex]"))
        .filter(node => node.tabIndex >= 0 && !node.disabled && node.checkVisibility() && !node.closest("[inert]"));
      document.activeElement.blur()`)
      const total = await evaluate("expected.length")
      for (let i = 0; i < total+3; i++) {
        await press("keyDown")
        await press("keyUp")
        await evaluate("reached.push(document.activeElement)")
      }
      return evaluate(`(() => {
        const label = node => node.id || node.getAttribute("aria-label") || node.textContent.trim().slice(0,30)
        const stops = reached.filter(node => node !== document.body)
        const order = stops.slice(0,new Set(stops).size)
        // Tab starts where the focus last was, so the order may wrap around once.
        const wraps = order.filter((node,i) => i && !(order[i-1].compareDocumentPosition(node) & 4)).length
        return {total:expected.length,missed:expected.filter(node => !stops.includes(node)).map(label),
          outside:stops.filter(node => !${root}.contains(node)).map(label),repeated:order.length-new Set(order).size,
          backwards:Math.max(0,wraps-1)}
      })()`)
    }
    const window = await tabs("document")
    assert.ok(window.total > 8)
    assert.deepEqual(window,{total:window.total,missed:[],outside:[],repeated:0,backwards:0})
    await evaluate("$('settings').click(); frame()")
    const dialog = await tabs("$('preferences')")
    assert.ok(dialog.total > 4)
    assert.deepEqual(dialog,{total:dialog.total,missed:[],outside:[],repeated:0,backwards:0})
  })

  test("Settings says what Google sends before a sign-in and opens Privacy and Terms",options,async t => {
    const {evaluate} = await desktop(t,1440,900)
    await evaluate(`{
      const {core} = window.__TAURI__, invoke = core.invoke
      window.pages = []
      core.invoke = async (name,args) => name !== "open_page" ? invoke(name,args) :
        window.pages.push(args.page) > 2 ? Promise.reject("no browser") : null
      $("settings").click()
      $("advanced").open = true
    }`)
    const note = mode => evaluate(`$("mode").value = "${mode}"; $("mode").dispatchEvent(new Event("change",{bubbles:true}));
      $("sign-in-note").checkVisibility() && $("sign-in-note").textContent`)
    assert.equal(await note("status"),false)
    assert.equal(await note("login"),"Google sends Fern your email, name and picture. For people of 16 or older. Privacy")
    await evaluate('document.querySelectorAll("#preferences [data-page]").forEach(node => node.click()); frame()')
    assert.deepEqual(await evaluate("pages"),["privacy","privacy","terms"])
    assert.equal(await evaluate('$("page-error").textContent'),"Your browser did not open. Go to fern-agent.com/terms.")
  })

  test("The command menu leaves nothing behind",options,async t => {
    const {evaluate} = await desktop(t,1440,900)
    const left = "({open:!$('commands').hidden,rows:$('commands').children.length,active:$('message').hasAttribute('aria-activedescendant')})"
    for (const leave of ["$('message').blur()","$('transcript').dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}))",
      "keypress($('message'),'Escape')"]) {
      await evaluate("$('message').focus(); $('message').value = '/'; $('message').oninput()")
      assert.equal(await evaluate("$('commands').hidden"),false)
      await evaluate(leave)
      assert.deepEqual(await evaluate(left),{open:false,rows:0,active:false},leave)
    }
  })
})
