// An empty chat. It has no script of its own, so it says so.
import type { Job } from "../job"

const answer = `This preview has no model behind it, so no agent starts here. In the app, I would now read the project, split your job into tasks, write the checks for each of them and start the agents.

**#/run** in the address shows how that goes.`

export function fresh(job: Job) {
  job.heard = () => function* () {
    yield 600
    yield* job.say(answer)
  }
}
