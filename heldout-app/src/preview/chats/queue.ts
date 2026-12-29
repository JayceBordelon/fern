// The running session: a job queue moves from Redis to Postgres. It goes on until an agent needs an answer, and to its
// end once the user gave one.
import { Agent } from "../../state/agents"
import { Job, type Check } from "../job"
import type { Playback } from "../playback"
import type { Script } from "../stage"
import { afterAnswer, answers, backfill, claimLoop, loadTest, retries, schema, switchOver, type Pick } from "./queue-work"

const request = "Move our job queue from Redis to Postgres without losing a job. Workers must not notice, and we must be able to switch back."

const split = `Workers only know the interface \`Queue\`, so Postgres can stand behind it and no worker changes. I split the job into five tasks. The tables come first, because three tasks build on them, and the switch comes last.

Each task has its own checks, and the agents never see them.`

const question = `**Should Backfill run 1,204 past due jobs now, or skip them?**

They came due while the workers were down last night. All at once they would be 40 times the usual load. The other agents go on.`

const done = (past: string) => `The queue runs on Postgres behind a flag, and no job was lost.

- **Switch over:** set \`QUEUE=postgres\`. Workers follow within 5 seconds, without a restart.
- **Switch back:** set \`QUEUE=redis\`. Both queues get every new job, so nothing is missing there.
- **Speed:** with 64 workers a claim takes 4.1 ms at p95.
- **Past due jobs:** ${past}

All 21 checks and all 258 tests pass.`

const options = ["Run them over 10 minutes", "Skip them and log their IDs"]

// One second of the replay is half a minute of the job.
const pace = 30

export function queue(playback: Playback) {
  const job = new Job("run", { title: "Move the queue to Postgres", project: "payments-api" }, playback, pace)
  const { stage, chat: { agents } } = job
  const all = {
    schema: new Agent("schema", "Schema"),
    claim: new Agent("claim", "Claim loop"),
    retries: new Agent("retries", "Retries"),
    backfill: new Agent("backfill", "Backfill"),
    flag: new Agent("flag", "Feature flag"),
  }
  const load = new Agent("load", "Load test", "claim")
  const is = (state: string, ...who: Agent[]) => who.every(({ row }) => row.get().state === state)
  let answer: Pick | null = null

  const review = (agent: Agent, checks: readonly Check[], says: string, then: () => void = () => {}) => function* (): Script {
    yield* job.check(agent, checks)
    job.accept(agent)
    yield* job.say(says)
    then()
  }

  function* writeSchema(): Script {
    yield* job.work(all.schema, schema.steps)
    job.handIn(all.schema, review(all.schema, schema.checks, "**Schema** is accepted, all 4 checks pass. Claim loop, Retries and Backfill start now.", () => {
      for (const agent of [all.claim, all.retries, all.backfill]) job.start(agent)
    }))
  }

  function* writeClaim(): Script {
    yield () => is("working", all.claim)
    yield 900
    yield* job.work(all.claim, claimLoop.before, 0, 0.5)
    job.add(load)
    job.start(load)
    stage.play(measure())
    yield 300
    yield* job.work(all.claim, claimLoop.after, 0.5, 0.9)
    if (!is("finished", load)) {
      job.change(all.claim, { now: "Waiting for Load test" })
      yield () => is("finished", load)
    }
    yield* job.work(all.claim, claimLoop.last, 0.9)
    job.handIn(all.claim, review(all.claim, claimLoop.checks, "**Claim loop** is accepted, all 5 checks pass. With 64 workers a claim takes 4.1 ms at p95."))
  }

  function* measure(): Script {
    yield 900
    yield* job.work(load, loadTest)
    agents.send("load", "claim", "done")
    job.accept(load)
  }

  function* writeRetries(): Script {
    yield () => is("working", all.retries)
    yield 1500
    yield* job.work(all.retries, retries.steps)
    job.handIn(all.retries, function* () {
      const passes = yield* job.check(all.retries, retries.checks, false)
      yield* job.say(`**Retries** goes back, ${passes} of 4 checks pass. A dead job keeps the error of its fourth failure instead of its last one. I ran that check again on a fresh database and got the same result.`)
      job.sendBack(all.retries)
    })
    yield () => is("returned", all.retries)
    yield 2500
    yield* job.work(all.retries, retries.again)
    job.handIn(all.retries, review(all.retries, retries.checks, "**Retries** is accepted on its second attempt, all 4 checks pass."))
  }

  function* writeBackfill(): Script {
    yield () => is("working", all.backfill)
    yield 2200
    yield* job.work(all.backfill, backfill.steps, 0, 0.55)
    agents.send("backfill", "lead", "question")
    job.change(all.backfill, { now: "Waiting for an answer" })
    yield 1200
    yield () => !job.thinks
    job.ask(all.backfill, question, options)
    yield () => is("working", all.backfill)
    yield 1700
    const pick = answer!, check = { run: "node checks/past-due.mjs", evidence: answers[pick].evidence }
    yield* job.work(all.backfill, afterAnswer(pick), 0.55)
    job.handIn(all.backfill, review(all.backfill, [...backfill.checks, check], "**Backfill** is accepted, all 4 checks pass. Every job from Redis is in Postgres."))
  }

  function* writeFlag(): Script {
    yield () => is("finished", all.claim, all.retries, all.backfill) && !job.thinks
    job.start(all.flag)
    yield 1100
    yield* job.work(all.flag, switchOver.steps)
    job.handIn(all.flag, review(all.flag, switchOver.checks, done(answers[answer!].end)))
  }

  job.answered = (text) => {
    const pick = answer = text === options[0] ? "run" : text === options[1] ? "skip" : "own"
    job.hear(text, function* () {
      yield 400
      yield* job.say(answers[pick].said)
      agents.send("lead", "backfill", "answer")
      job.change(all.backfill, { state: "working", now: "Reading your answer" })
    })
  }

  job.heard = (text) => function* () {
    yield 500
    const named = Object.values(all).find(({ row }) => text.toLowerCase().includes(row.get().title.toLowerCase()))
    if (!named) return yield* job.say("Noted. I check the open tasks against it.")
    const { title, state } = named.row.get()
    if (state === "finished") return yield* job.say(`${title} is finished and accepted. Should I send it back with this?`)
    if (state === "queued") return yield* job.say(`Noted. ${title} gets it together with its task.`)
    yield* job.say(`I told ${title}. It reads your message after its current step.`)
    agents.send("lead", named.key, "note")
  }

  const steps = ["Read how workers use the queue", "Write the checks for each task", "Start the agents"]
  job.hear(request, function* () {
    yield 400
    job.plan(steps, 0)
    yield* job.call({ kind: "read", target: "src/queue/types.ts" }, 0.5)
    yield* job.call({ kind: "read", target: "src/queue/redis.ts" }, 0.6)
    yield* job.call({ kind: "grep", target: "queue.claim" }, 0.4, "4 workers call it, all through src/queue/index.ts.")
    job.plan(steps, 1)
    yield* job.call({ kind: "write", target: "checks/", args: [] }, 0.8)
    job.plan(steps, 2)
    yield* job.say(split)
    job.plan(steps, 3)
    job.add(...Object.values(all))
    job.start(all.schema)
    for (const script of [writeSchema(), writeClaim(), writeRetries(), writeBackfill(), writeFlag()]) stage.play(script)
  })
  return job
}
