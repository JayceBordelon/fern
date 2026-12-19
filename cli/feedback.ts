// Local, fixed checks for recurring failures. Never replay text from another task.
import type { Verdict } from './outbox'
import { RETENTION_MS } from './store'

const checks = {
  wrong_result: 'Compare the result with an independent reference before accepting it.',
  incomplete: 'Check each requested deliverable against the result.',
  broke_something: 'Run the neighboring regression tests as well as the focused test.',
  too_slow: 'Measure elapsed time on the same input before and after the change.',
  too_costly: 'Compare usage for the same workload before expanding the task.',
  other: null,
}

type Sample = { run: string; scope: string; failure: Verdict['failure']; at: number }

export class Feedback {
  private samples = new Map<string, Sample>()
  private account: string | null = null

  select(account: string | null) {
    if (account !== this.account) this.samples.clear()
    this.account = account
  }

  record(id: string, sample: Sample | null) {
    this.samples.delete(id)
    if (!this.account || !sample) return
    if (this.samples.size >= 256) this.samples.delete(this.samples.keys().next().value!)
    this.samples.set(id, sample)
  }

  suggest(run: string, scope: string, now: number) {
    if (!this.account) return
    const outcomes = new Map<string, Verdict['failure']>()
    for (const [id, sample] of this.samples) {
      if (now - sample.at >= RETENTION_MS) {
        this.samples.delete(id)
        continue
      }
      if (sample.scope !== scope || sample.run === run || sample.at > now) continue
      const prior = outcomes.get(sample.run)
      outcomes.delete(sample.run)
      outcomes.set(sample.run, prior === undefined || prior === sample.failure ? sample.failure : null)
    }
    const [first, second] = [...outcomes.values()].slice(-2)
    if (!first || first !== second || !checks[first]) return
    return { failure: first, prior_runs: 2, check: checks[first] }
  }
}
