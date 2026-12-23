// Opens the home page and moves the demo's clock by hand, for the still pictures and the tests.
export async function drive(page, origin) {
  await page.go(origin+"/")
  await page.evaluate(`(async () => {
    const frame = () => document.querySelector(".window iframe")
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) document.querySelector(".pause").click()
    while (!frame()?.contentWindow?.fern?.end) await new Promise(done => setTimeout(done,10))
    const demo = window.demo = frame().contentWindow
    const {play} = demo.fern
    demo.fern.pause()
    demo.fern.play = () => {}
    demo.fern.thaw()
    // Gives the clock back to the demo.
    window.go = () => {
      demo.fern.play = play
      play()
    }
    // Plays far faster than a person watches. The interface still gets a frame of its own in between.
    window.pass = async (ms, step = 32, times = 20) => {
      for (let left=ms;left>0 && !demo.fern.state.over;) {
        for (let i=0;i<times && left>0;i++,left-=step) demo.fern.tick(Math.min(step,left))
        await new Promise(done => demo.requestAnimationFrame(done))
      }
    }
    // Stops when the story waits for someone who does not come.
    window.seek = async to => {
      const {state} = demo.fern
      for (let still=0;state.time < to && !state.over;) {
        const before = state.time
        await pass(Math.min(640,(to-before)*1000+1))
        still = state.time === before ? still+1 : 0
        if (still > 100) throw new Error("The story stopped at "+before.toFixed(1)+" s")
      }
      return state.time
    }
  })()`)
}
