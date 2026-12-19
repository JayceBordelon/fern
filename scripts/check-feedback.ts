// Synthetic policy checks only. Model quality needs a separate held-out execution trial.
import { Feedback } from '../cli/feedback'
import { RETENTION_MS } from '../cli/store'
import type { Verdict } from '../cli/outbox'

type Outcome = Verdict['failure']
type Example = [run: string, scope: string, failure: Outcome, at?: number]
type Case = [name: string, history: Example[], expected: Outcome]
const miss: Example = ['a', 'here', 'incomplete']
const repeat: Example = ['b', 'here', 'incomplete']
const cases: Case[] = [
  ['empty history', [], null],
  ['single observation', [miss], null],
  ['same run twice', [miss, miss], null],
  ['different workspace', [miss, ['b', 'there', 'incomplete']], null],
  ['current run', [miss, ['current', 'here', 'incomplete']], null],
  ['expired', [miss, ['b', 'here', 'incomplete', 0]], null],
  ['conflicting evidence', [miss, ['b', 'here', 'too_slow']], null],
  ['newer success', [miss, repeat, ['c', 'here', null]], null],
  ['ambiguous failure', [['a', 'here', 'other'], ['b', 'here', 'other']], null],
  ['repeat', [miss, repeat], 'incomplete'],
  ['irrelevant later result', [miss, repeat, ['c', 'there', 'too_slow']], 'incomplete'],
  ['regression', [['a', 'here', 'broke_something'], ['b', 'here', 'broke_something']], 'broke_something'],
]
for (const policy of ['silent', 'last failure', 'scoped checks']) {
  let hits = 0
  let unwanted = 0
  let missed = 0
  for (const [name, history, expected] of cases) {
    const feedback = new Feedback()
    feedback.select('fixture')
    history.forEach(([run, scope, failure, at], i) => {
      feedback.record(String(i), { run, scope, failure, at: at ?? RETENTION_MS + i })
    })
    const actual = policy === 'silent' ? null : policy === 'last failure'
      ? history.findLast(row => row[2] !== null)?.[2] ?? null
      : feedback.suggest('current', 'here', RETENTION_MS + 100)?.failure ?? null
    if (actual && actual === expected) hits++
    if (actual && actual !== expected) unwanted++
    if (expected && actual !== expected) missed++
    if (policy === 'scoped checks' && actual !== expected) throw new Error(name)
  }
  console.log(`${policy}: ${hits} wanted, ${unwanted} unwanted, ${missed} missed`)
}
