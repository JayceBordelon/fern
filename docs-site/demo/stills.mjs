// Takes the still pictures of the home page from the demo itself: its first frame, and a busy moment
// for visitors without motion or JavaScript. build.mjs --stills runs this.
import {writeFileSync} from "node:fs"
import {join} from "node:path"
import {open, serve} from "../scripts/browser.mjs"
import {drive} from "./drive.mjs"

// Name, window, whether the page is without motion, and the second of the story.
const stills = [
  ["demo-start",1440,900,false,0],
  ["demo-start-phone",390,844,false,0],
  ["demo-busy",1440,900,true,35.6],
  ["demo-busy-phone",390,844,true,21.8],
]

export async function take(site) {
  const server = await serve(site)
  try {
    for (const [name,width,height,reduce,time] of stills) for (const scheme of ["dark","light"]) {
      const page = await open({width,height,scheme,reduce})
      try {
        await drive(page,server.origin)
        await page.evaluate(`seek(${time}).then(() => {
          document.querySelector(".window").style.cssText = "border-radius:0;box-shadow:none"
          document.querySelector(".window picture").remove()
          return new Promise(done => setTimeout(done,600))
        })`)
        const clip = await page.evaluate('(({x,y,width,height}) => ({x,y,width,height,scale:2}))(document.querySelector(".window").getBoundingClientRect())')
        const {data} = await page.send("Page.captureScreenshot",{format:"webp",quality:82,clip})
        writeFileSync(join(site,name+"-"+scheme+".webp"),Buffer.from(data,"base64"))
      } finally {
        await page.close()
      }
    }
  } finally {
    await server.close()
  }
}
