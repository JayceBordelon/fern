// How a task of a scripted chat goes: the agent works and hands in its result, the Orchestrator checks it, and accepts it
// or sends it back. A task can also need an answer of the user or fail.
import { Agent } from "../../state/agents"
import type { Check, Job, Work } from "../job"
import type { Script } from "../stage"

export interface Task {
  key: string
  title: string
  model: string
  effort?: string
  // The agent that started it, if that was not the Orchestrator. It reports to that agent.
  parent?: string
  // After its steps it starts another agent, waits for the result and goes on with more steps.
  starts?: { key: string; steps: readonly Work[] }
  // The tasks that have to be accepted first, and how many seconds later it starts.
  after?: readonly string[]
  delay?: number
  brief: string
  steps: readonly Work[]
  // What the user has to decide after the steps, and what the answer leads to.
  question?: { text: string; short: string; why: string; options: readonly string[]; answered: (text: string) => { says: string; steps: readonly Work[]; check?: Check } }
  // It stops after the steps, and starts again with others once the user says so.
  failure?: { reason: string; text: string; why: string; says: string; again: string; steps: readonly Work[] }
  result: string
  checks: readonly Check[]
  // A first result that is not good enough, and what the agent does then.
  returned?: { says: string; reason: string; followUp: string; pause?: number; steps: readonly Work[]; result: string }
  // What the Orchestrator says when it accepts the result.
  accepted: string
}

const open = ({ run: _, failed: __, evidence: ___, ...check }: Check) => check

export class Crew {
  readonly agents: ReadonlyMap<string, Agent>

  // `end` is what the Orchestrator says once everything is accepted.
  constructor(private readonly job: Job, private readonly tasks: readonly Task[], private readonly end: () => string, private readonly burn = 0.12) {
    this.agents = new Map(tasks.map(({ key, title, model, effort, parent, after, checks }) => {
      const say = after ? "After " + tasks.find(({ key }) => key === after[0])!.title : "Next"
      const agent = new Agent(key, { title, model, say, ...(effort && { effort }), ...(parent && { parent }) })
      agent.checks.set(checks.map(open))
      return [key, agent]
    }))
  }

  // Shows the agents and starts whoever does not have to wait.
  start() {
    const own = this.tasks.filter(({ parent }) => !parent)
    this.job.add(...own.map(({ key }) => this.agents.get(key)!))
    for (const task of own) this.job.stage.play(this.run(task))
  }

  accepted(...keys: string[]) {
    return keys.every((key) => this.agents.get(key)!.row.get().sign === "ok")
  }

  get done() {
    return this.accepted(...this.agents.keys())
  }

  private *run({ key, after = [], delay = 0.6, brief, steps, starts, question, failure, result, checks, returned, accepted, parent }: Task): Script {
    const { job } = this, agent = this.agents.get(key)!, all = [...checks], crew = this
    yield () => this.accepted(...after)
    yield delay * 1000
    if (parent) job.add(agent)
    job.start(agent, brief)
    yield 900
    const half = question || failure || starts ? 0.6 : 1
    yield* job.work(agent, steps, 0, half, this.burn)

    if (parent) {
      job.tell(key, parent, "done", result)
      return job.change(agent, { state: "done", sign: "ok", say: "Reported to " + job.chat.agents.name(parent), share: 1, endedAt: job.now })
    }

    if (starts) {
      job.stage.play(this.run(this.tasks.find(({ key }) => key === starts.key)!))
      job.change(agent, { state: "waiting", say: "For " + this.agents.get(starts.key)!.row.get().title })
      yield () => this.accepted(starts.key)
      yield* job.work(agent, starts.steps, half, 1, this.burn)
    }

    if (question) {
      let answer: ReturnType<typeof question.answered> | undefined
      job.answered = (text) => {
        answer = question.answered(text)
        const { says, check } = answer
        if (check) {
          all.push(check)
          agent.checks.set([...agent.checks.get(), open(check)])
        }
        job.hear(text, function* () {
          yield 400
          yield* job.say(says)
          job.tell("lead", key, "answer", text)
          job.change(agent, { state: "working", sign: "", say: "Reading answer" })
        })
      }
      const { text, short, why, options } = question
      job.tell(key, "lead", "question", text)
      job.ask({ agent: key, kind: "question", text, why, options }, short)
      yield () => agent.row.get().state === "working"
      yield 1200
      yield* job.work(agent, answer!.steps, half, 1, this.burn)
    }

    if (failure) {
      job.answered = (text) => job.hear(text === "Retry" ? "Retry " + agent.row.get().title + "." : text, function* () {
        yield 400
        yield* job.say(failure.says)
        job.tell("lead", key, "note", failure.again)
        job.change(agent, { state: "working", sign: "", say: "Reading the log", endedAt: null })
      })
      const { reason, text, why } = failure
      job.fail(agent, reason, { text, why, options: ["Retry"] })
      yield () => agent.row.get().state === "working"
      yield 1200
      yield* job.work(agent, failure.steps, half, 1, this.burn)
    }

    if (returned) {
      let back = false
      const { says, reason, followUp, pause = 1.7, steps } = returned
      this.review(agent, returned.result, function* () {
        yield* job.check(agent, all, false)
        yield* job.say(says)
        job.sendBack(agent, reason, followUp)
        back = true
      })
      yield () => back
      yield pause * 1000
      yield* job.work(agent, steps, 0, 1, this.burn)
      agent.checks.set(agent.checks.get().map((check) => ({ ...check, stale: true })))
    }

    this.review(agent, result, function* () {
      yield* job.check(agent, all)
      job.accept(agent)
      yield* job.say(crew.done ? crew.end() : accepted)
    })
  }

  private review(agent: Agent, result: string, body: () => Script) {
    this.job.handIn(agent, result, "Checking " + agent.row.get().title, body)
  }
}
