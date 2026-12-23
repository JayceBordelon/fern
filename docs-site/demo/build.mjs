// Builds the live demo on the home page from a Fern Desktop interface folder.
//
//   bun docs-site/demo/build.mjs [--stills] [desktop/ui] [site]
//
// The demo is the real interface. This takes its page, styles and modules as they are and adds a
// fake bridge that plays story.json. Nothing here patches the app, so run it again after the app
// changes. The pictures shown before it loads are committed: --stills takes them again.
import {readFileSync, readdirSync} from "node:fs"
import {gzipSync} from "node:zlib"
import {dirname, join, resolve} from "node:path"
import {fileURLToPath} from "node:url"

const here = dirname(fileURLToPath(import.meta.url)), repo = resolve(here,"../..")
const read = (...path) => readFileSync(join(...path),"utf8")

async function bundle(entry, modules = {}, format = "iife") {
  const {outputs} = await Bun.build({
    entrypoints:[entry],target:"browser",format,minify:true,
    plugins:[{name:"fern",setup(build) {
      build.onResolve({filter:/^fern:/},({path}) => ({path,namespace:"fern"}))
      build.onResolve({filter:/^\.\/vendor\//},() => ({path:"fern:vendor",namespace:"fern"}))
      build.onLoad({filter:/.*/,namespace:"fern"},({path}) => ({contents:modules[path],loader:"js"}))
    }}]
  })
  return outputs[0].text()
}

// Text inside a script element must not close it.
const inline = text => text.replaceAll("</script","<\\/script").replaceAll("<!--","<\\!--")

export async function page(ui) {
  const palette = read(ui,"../../cli/assets/palette.json")
  const {routes} = JSON.parse(read(ui,"../../cli/models.json"))
  const {modelName} = await import(join(ui,"crew.js"))
  const models = routes.filter(m => m.available !== false)
    .map(({id, harness, efforts, defaultEffort}) => ({id,name:modelName(id),harness,efforts,defaultEffort}))
  const patches = Object.fromEntries(readdirSync(join(here,"orchid")).map(name => [name.replace(".patch",""),read(here,"orchid",name)]))
  let html = read(ui,"index.html")
  const sheets = [...html.matchAll(/<link rel="stylesheet" href="\.\/(.*?)">\s*/g)]
  const modules = [...html.matchAll(/<script type="module" src="\.\/(.*?)"><\/script>\s*/g)]
  for (const [tag] of [...sheets,...modules]) html = html.replace(tag,"")
  // The Dock icons are large and only a Mac app can set them, so the page never shows that choice.
  const css = sheets.filter(([, name]) => !name.startsWith("vendor")).map(([, name]) => read(ui,name)
    .replace(/url\(["']?\.\/dock\/.*?\)/g,"none")
    .replace(/url\(["']?(?:\.\/)?([^"'():]+\.svg)["']?\)/g,(_, file) =>
      'url("data:image/svg+xml;base64,'+readFileSync(join(ui,file),"base64")+'")')).join("\n")
  const app = await bundle("fern:app",{
    "fern:app":modules.map(([, name]) => "import "+JSON.stringify(join(ui,name))).join("\n"),
    // Only the terminal needs these, and a page cannot open one.
    "fern:vendor":'throw "This demo cannot open a terminal. Fern Desktop can."'
  },"esm")
  const demo = await bundle(join(here,"page.js"),{"fern:patches":"export default "+JSON.stringify(patches)})
  const data = "window.fernPalette="+palette.trim()+";window.fernModels="+JSON.stringify(models)+";"
  return html
    .replace("</head>",() => "<style>"+css+read(here,"demo.css")+"</style><script>"+inline(data+"\n"+demo)+"</script></head>")
    .replace("</body>",() => "<script type=\"module\">"+inline(app)+"</script></body>")
}

export async function build(ui, site) {
  const host = await bundle(join(here,"host.js"),{"fern:page":"export default "+JSON.stringify(await page(ui))})
  await Bun.write(join(site,"demo.js"),host)
  return {raw:Buffer.byteLength(host),packed:gzipSync(host,{level:9}).length}
}

if (import.meta.main) {
  const paths = process.argv.slice(2).filter(arg => arg !== "--stills")
  const ui = resolve(paths[0] || join(repo,"desktop/ui")), site = resolve(paths[1] || join(repo,"site"))
  const {raw, packed} = await build(ui,site)
  console.log("Built "+join(site,"demo.js")+" from "+ui+"\n"+(raw/1024).toFixed(1)+" KB, "+(packed/1024).toFixed(1)+" KB compressed")
  if (process.argv.includes("--stills")) await (await import("./stills.mjs")).take(site)
}
