// How a task of a scripted chat goes: the agent works and hands in its result, the Orchestrator checks it, and accepts it
// or sends it back. A task can also need an answer of the user or fail.
import { Agent } from "../../state/agents"
import { arrival, type Asked, type Check, type Job, type Work } from "../job"
import type { Script } from "../stage"

export interface Task {
  key: string
  title: string
  // The agent that started it, if that was not the Orchestrator. It reports to that agent.
  parent?: string
  // After its steps it starts another agent, waits for the result and goes on with more steps.
  starts?: { key: string; steps: readonly Work[] }
  // The tasks that have to be accepted first, and how many seconds later it starts.
  after?: readonly string[]
  delay?: number
  // It only comes up once the tasks before it are accepted, in the message that says so.
  later?: boolean
  steps: readonly Work[]
  // What the user has to decide after the steps, and what the answer leads to.
  question?: Asked & { answered: (text: string) => { says: string; steps: readonly Work[]; check?: Check } }
  // It fails after the steps, and starts again with others once the user says so. The second option leaves it as it is, and
  // `left` is what the Orchestrator says to that.
  failure?: Asked & { says: string; steps: readonly Work[]; left: string }
  checks: readonly Check[]
  // A first result that is not good enough, how long the agent thinks about that, and what it does then.
  returned?: { says: string; pause?: number; steps: readonly Work[] }
  // What the Orchestrator says when it accepts the result.
  accepted: string
}

// An answer in the user's own words that wants no other attempt.
const refusal = /^\W*(no|nope|not|don.?t|stop|leave)\b/i

export class Crew {
  readonly agents: ReadonlyMap<string, Agent>

  // `end` is what the Orchestrator says once everything is accepted.
  constructor(private readonly job: Job, private readonly tasks: readonly Task[], private readonly end: () => string) {
    this.agents = new Map(tasks.map(({ key, title, parent }) => [key, new Agent(key, title, parent)]))
  }

  // Shows the agents and starts whoever does not have to wait.
  start() {
    this.begin(this.tasks.filter(({ parent, later }) => !parent && !later))
  }

  private begin(tasks: readonly Task[]) {
    if (!tasks.length) return
    this.job.add(...tasks.map(({ key }) => this.who(key)))
    for (const task of tasks) this.job.stage.play(this.run(task))
  }

  who(key: string) {
    const agent = this.agents.get(key)
    if (!agent) throw new Error("No task has the key " + key)
    return agent
  }

  accepted(...keys: readonly string[]) {
    return keys.every((key) => this.who(key).row.get().state === "finished")
  }

  get done() {
    return this.accepted(...this.agents.keys())
  }

  private *run({ key, after = [], delay = 0.6, steps, starts, question, failure, checks, returned, accepted, parent }: Task): Script {
    const { job } = this, { agents } = job.chat, agent = this.who(key), all = [...checks], crew = this
    yield () => this.accepted(...after)
    yield delay * 1000
    job.start(agent)
    yield 900
    const half = question || failure || starts ? 0.6 : 1
    yield* job.work(agent, steps, 0, half)

    if (parent) {
      agents.send(key, parent, "done")
      yield arrival
      return job.accept(agent)
    }

    if (starts) {
      this.begin(this.tasks.filter((task) => task.key === starts.key))
      job.change(agent, { now: "Waiting for " + agents.name(starts.key) })
      yield () => this.accepted(starts.key)
      yield* job.work(agent, starts.steps, half, 1)
    }

    if (question) {
      let next: readonly Work[] = []
      yield* job.ask(agent, question, (text) => {
        const answer = question.answered(text)
        if (answer.check) all.push(answer.check)
        next = answer.steps
        return answer
      })
      yield 1200
      yield* job.work(agent, next, half, 1)
    }

    if (failure) {
      const { options: [, leave], left } = failure
      const again = yield* job.ask(agent, { ...failure, failed: true }, (text) => (text === leave || refusal.test(text) ? { says: left, leaves: true } : failure))
      if (!again) return
      yield 1200
      yield* job.work(agent, failure.steps, half, 1)
    }

    if (returned) {
      job.handIn(agent, function* () {
        yield* job.check(agent, all, false)
        yield* job.say(returned.says)
        job.sendBack(agent)
      })
      yield () => agent.row.get().state === "returned"
      yield (returned.pause ?? 1.7) * 1000
      yield* job.work(agent, returned.steps, 0, 1)
    }

    job.handIn(agent, function* () {
      yield* job.check(agent, all)
      job.accept(agent)
      yield* job.say(crew.done ? crew.end() : accepted)
      crew.begin(crew.tasks.filter((task) => task.later && task.after?.includes(key) && crew.accepted(...task.after)))
    })
  }
}
