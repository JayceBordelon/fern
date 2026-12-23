import { assertEquals, assertThrows } from 'jsr:@std/assert@1.0.19'
import { HttpError, MAX_FAILURES, parseFailures, parsePage, parseSince, rejectParams } from '../api/validate.ts'

const now = () => '2026-12-19T12:00:00Z'

Deno.test('parseFailures accepts one failure or a batch up to the limit', () => {
  const single = { occurred_at: now(), output: 'H4sI' }
  const one = parseFailures(single)
  assertEquals(one.length, 1)
  assertEquals(one[0]?.id, null)
  assertEquals(one[0]?.output, 'H4sI')
  assertEquals(one[0]?.repo, null)

  const batch = Array.from({ length: MAX_FAILURES }, () => single)
  assertEquals(parseFailures(batch).length, MAX_FAILURES)
  assertThrows(() => parseFailures([]), HttpError)
  assertThrows(() => parseFailures([...batch, single]), HttpError)
})

Deno.test('parseFailures rejects unknown fields and bad transport types', () => {
  const base = { occurred_at: now(), output: 'H4sI' }
  for (const bad of [
    null, 'text', 42, [null],
    { ...base, user_id: crypto.randomUUID() },
    { ...base, extra: true },
    { ...base, id: null },
    { ...base, id: 123 },
    { output: 'H4sI' },
    { ...base, occurred_at: 'today' },
    { ...base, quota_reset_at: 'later' },
    { ...base, occurred_at: '2026-02-30T00:00:00Z' },
    { ...base, occurred_at: '2026-01-01T00:00:00+19:00' },
    { ...base, harness: 123 },
    { ...base, explanation: 'has\0nul' },
    { ...base, output: '' },
    { ...base, output: 'not-base64!' },
    { ...base, output: 'abc' },
    { ...base, prompt: 123 },
  ]) {
    assertThrows(() => parseFailures(bad), HttpError, undefined, JSON.stringify(bad))
  }
})

Deno.test('query parameter parsers validate since, page and empty params', () => {
  assertEquals(parseSince(new URLSearchParams()), null)
  assertEquals(parseSince(new URLSearchParams('since=2026-12-19T12:00:00Z')), '2026-12-19T12:00:00Z')
  for (const q of ['since=today', 'since=2026-02-30T00:00:00Z', 'since=2026-12-19T12:00:00Z&since=2026-12-19T13:00:00Z', 'after=0']) {
    assertThrows(() => parseSince(new URLSearchParams(q)), HttpError, undefined, q)
  }

  assertEquals(parsePage(new URLSearchParams()), null)
  assertEquals(parsePage(new URLSearchParams('page=1')), 1)
  for (const q of ['page=0', 'page=-1', 'page=abc', 'page=1&page=2', 'other=1']) {
    assertThrows(() => parsePage(new URLSearchParams(q)), HttpError, undefined, q)
  }

  rejectParams(new URLSearchParams())
  assertThrows(() => rejectParams(new URLSearchParams('foo=bar')), HttpError)
})
