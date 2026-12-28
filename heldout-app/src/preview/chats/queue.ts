// The running session: a job queue moves from Redis to Postgres. It goes on until an agent needs an answer, and to its
// end once the user gave one.
import { Agent } from "../../state/agents"
import { Job, type Check } from "../job"
import type { Playback } from "../playback"
import type { Script } from "../stage"
import { afterAnswer, claimLoop, copy, load, retries, schema, switchOver, type Pick } from "./queue-work"

const request = "Move our job queue from Redis to Postgres without losing a job. Workers must not notice, and we must be able to switch back."

const split = `Workers only know the interface \`Queue\`, so Postgres can stand behind it and no worker changes. I split the job into five tasks:

1. **Schema** adds the tables for jobs.
2. **Claim loop** gives each job to exactly one worker.
3. **Retries** keeps the delays and the limit of today.
4. **Backfill** copies the jobs that still wait in Redis.
5. **Feature flag** picks the queue and switches back.

Schema goes first. Each task has its own checks, and the agents never see them.`

const done = (past: string) => `The queue runs on Postgres behind a flag, and no job was lost.

- **Switch over:** set \`QUEUE=postgres\`. Workers follow within 5 seconds, without a restart.
- **Switch back:** set \`QUEUE=redis\`. Both queues get every new job, so nothing is missing there.
- **Speed:** with 64 workers a claim takes 4.1 ms at p95.
- **Past due jobs:** ${past}

All 21 checks and all 258 tests pass.`

const settled: Record<Pick, { said: string; end: string }> = {
  run: { said: "Backfill spreads them over 10 minutes. I added that to its checks.", end: "1,204 jobs start spread over 10 minutes." },
  skip: { said: "Backfill skips them and logs their IDs. I added that to its checks.", end: "1,204 jobs were skipped, their IDs are in the log." },
  own: { said: "I passed your answer to Backfill and added it to its checks.", end: "1,204 jobs follow your answer." },
}
const options = ["Run them over 10 minutes", "Skip them and log their IDs"]

// One second of the replay is half a minute of the job.
const pace = 30

export function queue(playback: Playback) {
  const job = new Job("run", { title: "Move the queue to Postgres", project: "payments-api" }, playback, pace)
  const { stage, chat: { agents } } = job
  const agent = (key: string, title: string, model: string, brief: { checks?: readonly Check[] }, more = {}) => {
    const made = new Agent(key, { title, model, ...more })
    made.checks.set((brief.checks ?? []).map(({ run: _, failed: __, evidence: ___, ...check }) => check))
    return made
  }
  const all = {
    schema: agent("schema", "Schema", "Astra 6.3", schema, { say: "Next" }),
    claim: agent("claim", "Claim loop", "Opus 5.6", claimLoop, { say: "After Schema" }),
    retries: agent("retries", "Retries", "Sol 6.2", retries, { say: "After Schema" }),
    backfill: agent("backfill", "Backfill", "Neon 4", copy, { say: "After Schema" }),
    flag: agent("flag", "Feature flag", "Opus 5.6", switchOver, { say: "After Claim loop" }),
  }
  const bench = agent("load", "Load test", "Haiku 5.5", {}, { parent: "claim", effort: "Medium" })
  const ok = (...who: Agent[]) => who.every(({ row }) => row.get().sign === "ok")
  let answer: Pick | null = null

  // What Feature flag still waits for.
  function waits() {
    if (all.flag.row.get().state !== "queued") return
    const open = [all.claim, all.retries, all.backfill].filter((agent) => !ok(agent)).map(({ row }) => row.get().title)
    all.flag.row.patch({ say: open.length ? "After " + open[0] : "Next" })
  }

  function review(agent: Agent, checks: readonly Check[], says: string, then: () => Script) {
    return function* (): Script {
      yield* job.check(agent, checks)
      job.accept(agent)
      waits()
      yield* job.say(says)
      yield* then()
    }
  }
  function* nothing(): Script {}

  function* writeSchema(): Script {
    yield* job.work(all.schema, schema.steps, 0, 1, 0.34)
    job.handIn(all.schema, "The table, an index for due jobs and the rollback are in place.", "Checking Schema", review(
      all.schema, schema.checks, "**Schema** is accepted, all 4 checks pass. Claim loop, Retries and Backfill start now.", function* () {
        job.start(all.claim, claimLoop.brief)
        job.start(all.retries, retries.brief)
        job.start(all.backfill, copy.brief)
      }))
  }

  function* writeClaim(): Script {
    yield () => all.claim.row.get().state === "working"
    yield 900
    yield* job.work(all.claim, claimLoop.before, 0, 0.5, 0.2)
    job.add(bench)
    job.start(bench, load.brief)
    stage.play(measure())
    yield 300
    yield* job.work(all.claim, claimLoop.after, 0.5, 0.9, 0.2)
    if (bench.row.get().sign !== "ok") {
      job.change(all.claim, { state: "waiting", say: "For Load test" })
      yield () => ok(bench)
    }
    yield* job.work(all.claim, claimLoop.last, 0.9, 1, 0.2)
    job.handIn(all.claim, "Workers claim from Postgres. With 64 workers a claim takes 4.1 ms at p95.", "Checking Claim loop", review(
      all.claim, claimLoop.checks, "**Claim loop** is accepted, all 5 checks pass. With 64 workers a claim takes 4.1 ms at p95.", nothing))
  }

  function* measure(): Script {
    yield 900
    yield* job.work(bench, load.steps, 0, 1, 0.002)
    job.tell("load", "claim", "done", "p95 is 2.0 ms with 8 workers, 4.1 ms with 64 and 22 ms with 256.")
    job.change(bench, { state: "done", sign: "ok", say: "Reported to Claim loop", endedAt: job.now })
  }

  function* writeRetries(): Script {
    yield () => all.retries.row.get().state === "working"
    yield 1500
    yield* job.work(all.retries, retries.steps, 0, 1, 0.06)
    let back = false
    job.handIn(all.retries, "Failed jobs are retried and move to dead_jobs after the fifth failure.", "Checking Retries", function* () {
      const passes = yield* job.check(all.retries, retries.checks, false)
      yield* job.say(`**Retries** goes back, ${passes} of 4 checks pass. A dead job keeps the error of its fourth failure instead of its last one. I ran that check again on a fresh database and got the same result.`)
      job.sendBack(all.retries, "Last error is lost", retries.followUp)
      back = true
    })
    yield () => back
    yield 1700
    yield* job.work(all.retries, retries.again, 0, 1, 0.06)
    all.retries.checks.set(all.retries.checks.get().map((check) => ({ ...check, stale: true })))
    job.handIn(all.retries, "A dead job now keeps the error of its last failure.", "Checking Retries", review(
      all.retries, retries.checks, "**Retries** is accepted on its second attempt, all 4 checks pass.", nothing))
  }

  function* writeBackfill(): Script {
    yield () => all.backfill.row.get().state === "working"
    yield 2200
    yield* job.work(all.backfill, copy.steps, 0, 0.55, 0.13)
    const text = "1,204 delayed jobs are past due. Run them now or skip them?"
    job.tell("backfill", "lead", "question", text)
    job.change(all.backfill, { state: "waiting", say: "For Orchestrator" })
    let asked = false
    job.think({ from: "agent", cause: [{ from: "backfill", kind: "question" }] }, "Reading a question", function* () {
      yield 700
      yield* job.say("**Backfill** found 1,204 delayed jobs that are past due. Only you can say what should happen to them, so the question is below. The other agents go on.")
      job.ask({
        agent: "backfill", kind: "question", text, options,
        why: "They came due while the workers were down last night. All at once they would be 40 times the usual load.",
      }, "Run or skip jobs?")
      asked = true
    })
    yield () => asked && !!answer
    const pick = answer!
    yield 1700
    yield* job.work(all.backfill, afterAnswer(pick), 0.55, 1, 0.13)
    const { check, evidence } = copy.answered[pick]
    const checks: Check[] = [...copy.checks, { id: "due", pass: check, evidence, run: "node checks/past-due.mjs", check: "Compare the past due IDs with your answer.", basis: { kind: "answer", text: given } }]
    job.handIn(all.backfill, "All 8,412 jobs are in Postgres.", "Checking Backfill", review(
      all.backfill, checks, "**Backfill** is accepted, all 4 checks pass. Every job from Redis is in Postgres.", nothing))
  }
  let given = ""

  function* writeFlag(): Script {
    yield () => ok(all.claim, all.retries, all.backfill)
    yield () => agents.lead.row.get().state !== "working"
    job.start(all.flag, switchOver.brief)
    yield 1100
    yield* job.work(all.flag, switchOver.steps, 0, 1, 0.2)
    job.handIn(all.flag, "The flag picks the queue. Both queues get every new job.", "Checking Feature flag", review(
      all.flag, switchOver.checks, done(settled[answer!].end), nothing))
  }

  job.answered = (text) => {
    given = text
    answer = text === options[0] ? "run" : text === options[1] ? "skip" : "own"
    const pick = answer
    job.hear(text, function* () {
      yield 400
      yield* job.say(settled[pick].said)
      const { checks } = all.backfill, { check } = copy.answered[pick]
      if (!checks.get().some(({ id }) => id === "due")) checks.set([...checks.get(), { id: "due", pass: check, check: "Compare the past due IDs with your answer.", basis: { kind: "answer", text } }])
      job.tell("lead", "backfill", "answer", text)
      job.change(all.backfill, { state: "working", sign: "", say: "Reading answer" })
    })
  }

  job.heard = (text) => function* () {
    yield 500
    const named = Object.values(all).find(({ row }) => text.toLowerCase().includes(row.get().title.toLowerCase()))
    if (!named) return yield* job.say("Noted. I check the open tasks against it.")
    const { title, sign, state } = named.row.get()
    if (sign === "ok") return yield* job.say(`${title} is finished and accepted. Should I send it back with this?`)
    if (state === "queued") return yield* job.say(`Noted. ${title} gets it together with its task.`)
    yield* job.say(`I told ${title}. It reads your message after its current step.`)
    job.tell("lead", named.key, "note", text)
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
    job.start(all.schema, schema.brief)
    for (const script of [writeSchema(), writeClaim(), writeRetries(), writeBackfill(), writeFlag()]) stage.play(script)
  })
  return job
}
