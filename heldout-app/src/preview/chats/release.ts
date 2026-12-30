// A long chat in which most of the work is over. The panel shows only what is left of it.
import type { Chat, Host } from "../host"
import { Agent, type Job } from "../job"
import type { Script } from "../stage"

const request = "Get version 4 of the web shop ready for the release on Monday."
const split = "Five things are open, and none of them depends on another one. Each gets an agent of its own."

const first = [
  new Agent("prices", "Prices with VAT", "", [], "claude-sonnet-5-6"), new Agent("search", "Search without accents", "", [], "gpt-6-luna"), new Agent("mails", "Order mails in dark mode", "", [], "gemini-4-neon"),
  new Agent("stock", "Stock per warehouse", "", [], "gpt-6.3-astra"), new Agent("photos", "Smaller product photos", "", [], "claude-sonnet-5-6"),
]
const checks = [
  new Agent("checkout", "Checkout on small screens"), new Agent("translations", "Missing translations", "", [], "gpt-6-luna"), new Agent("legal", "Cookie notice", "", [], "claude-sonnet-5-6"),
]
const helpers = [new Agent("safari", "Checkout in Safari", "checkout", [], "gpt-6.3-astra"), new Agent("firefox", "Checkout in Firefox", "checkout", [], "gpt-6.3-astra")]
const last = new Agent("load", "Load test with 2,000 customers", "", [], "gpt-6.3-astra")

// Every chat has agents of its own.
const own = (list: readonly Agent[]) => list.map(({ key, title, parent, after, model }) => new Agent(key, title, parent, after, model))

function play(job: Job, atWork: boolean) {
  const done = own(first), reported = own(checks), failed = atWork ? own(helpers) : [], working = atWork ? own([last]) : []
  const start = (agents: readonly Agent[]) => {
    job.add(...agents)
    for (const agent of agents) job.start(agent)
  }
  function* work(): Script {
    yield 6000
    for (const agent of done.slice(-1)) job.think(agent, "done", function* () {
      for (const one of done) job.accept(one)
      yield* job.say("All five are accepted. The checkout, the translations and the cookie notice come next.")
      for (const agents of [reported, failed, working]) start(agents)
    })
    yield () => reported.every(({ state }) => state === "working")
    yield 3000
    for (const agent of failed) job.change(agent, { state: "failed" })
    for (const agent of reported) job.change(agent, { state: "reported" })
    for (const agent of working) job.change(agent, { now: "Sending 400 orders per second", share: 0.4 })
    for (const agent of reported.slice(0, 1)) job.think(agent, "done", () => job.say(`${agent.title} is done. I check it together with the other two.`))
  }
  job.hear(request, () => job.say(split))
  start(done)
  job.stage.play(work())
  return { more: 25_000 }
}

export const release: Chat = { id: "release", project: "web-shop", request, play: (job) => play(job, true) }
export const checking: Chat = { id: "checking", project: "web-shop", request, play: (job) => play(job, false) }

// Claude Code reports the end of helpers that it never announced.
export function strays(host: Host) {
  for (let n = 0; n < 20; n++) host.row("event", { agent_id: "a" + n, kind: "agent_end", ok: true, seq: ++host.seq, ts_ms: host.now() })
}
