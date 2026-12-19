import { expect, test } from 'bun:test'
import { Feedback } from '../feedback'
import { RETENTION_MS } from '../store'

test('only recent independent runs can reinforce a check and corrections replace earlier evidence', () => {
  const feedback = new Feedback()
  const sample = { run: 'a', scope: 'one', failure: 'wrong_result' as const, at: 1 }
  feedback.select('owner')
  feedback.record('w1', sample)
  feedback.record('w2', sample)
  expect(feedback.suggest('c', 'one', 2)).toBeUndefined()
  feedback.record('w3', { ...sample, run: 'b' })
  expect(feedback.suggest('c', 'one', 2)?.failure).toBe('wrong_result')
  expect(feedback.suggest('a', 'one', 2)).toBeUndefined()
  expect(feedback.suggest('c', 'two', 2)).toBeUndefined()
  feedback.record('w3', { ...sample, run: 'b', failure: null })
  expect(feedback.suggest('c', 'one', 2)).toBeUndefined()
  feedback.record('w3', { ...sample, run: 'b' })
  expect(feedback.suggest('c', 'one', RETENTION_MS + 1)).toBeUndefined()
  for (const run of ['d', 'e']) feedback.record(run, { ...sample, run })
  feedback.select('other')
  feedback.select('owner')
  expect(feedback.suggest('c', 'one', 2)).toBeUndefined()
})
