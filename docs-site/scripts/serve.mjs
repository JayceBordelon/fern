// Serves site/ the way Vercel does, from the same vercel.json: clean URLs, redirects, headers and the 404 page.
// Usage: node docs-site/scripts/serve.mjs [port]. Each request prints one JSON line.
import {createServer} from "node:http"
import {readFile} from "node:fs/promises"
import {readFileSync} from "node:fs"
import {extname, join, normalize} from "node:path"
import {fileURLToPath} from "node:url"

const types = {".html":"text/html; charset=utf-8",".css":"text/css; charset=utf-8",".js":"text/javascript; charset=utf-8",
  ".mjs":"text/javascript; charset=utf-8",".json":"application/json",".xml":"application/xml",
  ".txt":"text/plain; charset=utf-8",".md":"text/markdown; charset=utf-8",
  ".svg":"image/svg+xml",".webp":"image/webp",".png":"image/png",".woff2":"font/woff2"}

// Vercel anchors a source and a header value the same way. Named segments and other conditions are not used in site/.
function rule({source, has = [], ...rest}) {
  if (source.includes(":") || has.some(h => h.type !== "header")) throw new Error("serve.mjs cannot read the rule for "+source)
  return {...rest, source: new RegExp("^"+source+"$"), has: has.map(h => [h.key, new RegExp("^"+h.value+"$")])}
}

export function serve(root, {port = 0, log = () => {}} = {}) {
  const config = JSON.parse(readFileSync(join(root,"vercel.json"),"utf8"))
  const redirects = [
    {source:/^\/(?:(.+)\/)?index(?:\.html)?\/?$/,has:[],destination:"/$1",permanent:true},
    {source:/^\/(.*)\.html\/?$/,has:[],destination:"/$1",permanent:true},
    ...(config.redirects || []).map(rule)]
  const headers = (config.headers || []).map(rule)
  const server = createServer(async (request, response) => {
    const path = normalize(decodeURIComponent(new URL(request.url,"http://x").pathname))
    const match = r => r.has.every(([key,value]) => value.test(request.headers[key] || "")) && path.match(r.source)
    const end = (status, head, body) => {
      log({method:request.method,path,accept:request.headers.accept,agent:request.headers["user-agent"],status})
      response.writeHead(status,head)
      response.end(request.method === "HEAD" ? undefined : body)
    }
    // Redirects come before files on Vercel, so one can answer for a path that has a page.
    for (const r of redirects) {
      const found = match(r)
      if (found) return end(r.permanent === false ? 307 : 308,{location:r.destination.replace(/\$(\d)/g,(_,n) => found[n] || "")})
    }
    const head = {}
    for (const r of headers) if (match(r)) for (const {key,value} of r.headers) head[key.toLowerCase()] = value
    const names = path.endsWith("/") ? [path+"index.html"] : [path,path+".html",path+"/index.html"]
    for (const name of names) {
      if (name.includes("..")) break
      try {
        const body = await readFile(join(root,name))
        return end(200,{"content-type":types[extname(name)] || "application/octet-stream","content-length":body.length,...head},body)
      } catch { /* Try the next name, then the error page. */ }
    }
    end(404,{"content-type":types[".html"],...head},await readFile(join(root,"404.html")).catch(() => "Not found"))
  })
  return new Promise(resolve => server.listen(port,"127.0.0.1",() => {
    resolve({origin:"http://127.0.0.1:"+server.address().port,close:() => new Promise(done => server.close(done))})
  }))
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const site = fileURLToPath(new URL("../../site",import.meta.url))
  const {origin} = await serve(site,{port:Number(process.argv[2]) || 0,log:entry => console.log(JSON.stringify(entry))})
  console.error("Serving site/ at "+origin)
}
