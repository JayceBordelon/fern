import { assertEquals, assertThrows } from 'jsr:@std/assert@^1'
import { HttpError, parseEvaluations } from '../api/validate.ts'

const task = {
  id: crypto.randomUUID(), occurred_at: new Date().toISOString(), category: 'review',
  harness: 'codex', model: 'gpt-5', verdict: 'fail', failure: 'other',
}
const parse = (failure_trace: unknown) => parseEvaluations([{ ...task, failure_trace }])
const step = [0, 'tool', 'Read', 'failed', 'timeout', 0, 0]

Deno.test('step arrays have a 4096 byte limit in compact JSON', () => {
  const steps = Array(98).fill(step)
  const last = [...step]
  last[2] = 'a'.repeat(40)
  steps.push(last)
  assertEquals(JSON.stringify(steps).length, 4096)
  assertEquals(parse({ steps })[0]?.failure_trace, { harness_version: null, steps })
  last[2] += 'a'
  assertThrows(() => parse({ steps }), HttpError)
})

Deno.test('traces admit only ordered tuples of identifiers, fixed labels and counts', () => {
  for (const bad of [null, [], {}, { steps: 'text' }, { steps: [], path: 'private' }, { steps: [], harness_version: '/tmp/v1' }]) {
    assertThrows(() => parse(bad), HttpError)
  }
  for (const bad of [
    {}, [...step, 'args'], step.slice(1), [-1, ...step.slice(1)], [1.5, ...step.slice(1)],
    [0, 'prompt', null, null, null, 1, 0], [0, 'usage', 'Read', null, null, 1, 0],
    [0, 'tool', '/tmp/task', 'ok', null, 0, 0], [0, 'tool', 'cat file', 'ok', null, 0, 0],
    [0, 'tool', true, 'ok', null, 0, 0], [0, 'tool', 'Read', 'oops', null, 0, 0],
    [0, 'tool', 'Read', 'failed', 'unclassified', 0, 0], [0, 'tool', 'Read', 'ok', 'timeout', 0, 0],
    [0, 'usage', null, null, null, '1', 0], [0, 'usage', null, null, null, 0, 2147483648],
  ]) assertThrows(() => parse({ steps: [bad] }), HttpError)
  assertThrows(() => parse({ steps: [[1, ...step.slice(1)], step] }), HttpError)
})
