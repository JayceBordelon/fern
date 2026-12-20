import { expect, test } from 'bun:test'
import catalog from '../models.json'
import { FAILURE_WINDOW_DAYS, quotaReset, route, SIZES, TASKS, type Failure } from '../router'

const all = { claude: [], codex: [], gemini: [], '3p': [] }
const used = (used: number, window: '5h' | 'week' = '5h') => ({ plan: 'ChatGPT', window, used, resets_at: null })
const claudeAtOnePercent = [used(20), used(99, 'week')]
const day = 24 * 60 * 60 * 1000
const now = 30 * day
const haikuFailure: Failure = { model: 'claude-haiku-5-5', task: 'quick', at: now - 2 * day, blame: 'worker' }

test('the cheapest eligible model wins and catalog order breaks a price tie', () => {
  expect(route('quick', 'small', all, [])).toMatchObject({ harness: 'claude', model: 'claude-haiku-5-5', effort: 'low' })
  expect(route('quick', 'small', { gemini: [] }, []).model).toBe('gemini-4-hydrogen')
  expect(route('quick', 'large', { codex: [] }, []).model).toBe('gpt-6-luna')
  expect(route('implement_hard', 'large', all, []).model).toBe('gpt-6-luna')
})

test('a recent worker failure skips the cheapest model for that task', () => {
  const pick = route('quick', 'small', all, [haikuFailure], undefined, now)
  expect(pick.model).toBe('gpt-6-luna')
  expect(pick.reason).toBe('gpt-6-luna, cheapest without a recent failure, ~$0.001, skipped claude-haiku-5-5 (failed quick 2d ago), quota unknown')
  expect(route('quick', 'small', all, [{ ...haikuFailure, task: 'review' }], undefined, now).model).toBe(haikuFailure.model)
})

test('the cheapest model returns after its failure ages out', () => {
  const expiry = haikuFailure.at + FAILURE_WINDOW_DAYS * day
  expect(route('quick', 'small', all, [haikuFailure], undefined, expiry).model).toBe('gpt-6-luna')
  expect(route('quick', 'small', all, [haikuFailure], undefined, expiry + 1).model).toBe(haikuFailure.model)
})

test('an orchestrator failure does not count against a model', () => {
  const failures: Failure[] = [{ ...haikuFailure, blame: 'orchestrator' }]
  expect(route('quick', 'small', all, failures, undefined, now).model).toBe(haikuFailure.model)
})

test('no automatic route reuses a model still in its failure window', () => {
  const failures: Failure[] = [
    { model: 'gemini-4-hydrogen', task: 'review', at: now - day, blame: 'worker' },
    { model: 'gemini-4-hydrogen', task: 'review', at: now - 10 * day, blame: 'worker' },
    { model: 'gemini-4-carbon', task: 'review', at: now - 2 * day, blame: 'worker' },
    { model: 'gemini-helium', task: 'review', at: now - 3 * day, blame: 'worker' },
    { model: 'gemini-4-neon', task: 'review', at: now - 4 * day, blame: 'worker' },
  ]
  expect(() => route('review', 'small', { gemini: [] }, failures, undefined, now)).toThrow('Every eligible model failed')
})

test('effort grows with size within the model limits', () => {
  expect(route('implement_hard', 'small', { codex: [] }, [])).toMatchObject({ model: 'gpt-6-luna', effort: 'high' })
  expect(route('implement_hard', 'medium', { claude: [] }, [])).toMatchObject({ model: 'claude-haiku-5-5', effort: 'xhigh' })
  expect(route('implement_hard', 'large', { codex: [] }, [])).toMatchObject({ model: 'gpt-6-luna', effort: 'max' })
  expect(route('long_horizon', 'large', { gemini: [] }, [])).toMatchObject({ model: 'gemini-4-hydrogen', effort: 'xhigh' })
})

test('either exhausted window rules out the pool', () => {
  for (const window of ['5h', 'week'] as const) {
    const plans = { ...all, claude: [used(3), used(100, window)] }
    expect(route('quick', 'small', plans, []).model).toBe('gpt-6-luna')
    expect(() => route('quick', 'small', plans, [], 'claude-haiku-5-5')).toThrow('No available route')
  }
  expect(route('quick', 'small', { ...all, claude: [used(20), used(82, 'week')] }, [])).toMatchObject({
    model: 'claude-haiku-5-5',
    reason: expect.stringContaining('18% left'),
  })
})

test('a Claude pool with 1% left is skipped for long or large work when another pool has headroom', () => {
  const plans = { claude: claudeAtOnePercent, codex: [used(20)] }
  expect(route('long_horizon', 'large', plans, []).harness).toBe('codex')
  expect(route('implement', 'large', plans, []).harness).toBe('codex')
})

test('hard and long tasks require double the headroom at the same size', () => {
  const plans = { claude: [used(85)], codex: [used(70)] }
  expect(route('implement', 'medium', plans, []).harness).toBe('claude')
  expect(route('implement_hard', 'medium', plans, []).harness).toBe('codex')
  expect(route('long_horizon', 'medium', plans, []).harness).toBe('codex')
})

test('a Claude pool with 1% left can still serve a small quick task', () => {
  const pick = route('quick', 'small', { claude: claudeAtOnePercent, codex: [used(99.5)] }, [])
  expect(pick.model).toBe('claude-haiku-5-5')
  expect(pick.reason).toContain('1% left')
})

test('low headroom rules out a pool even when no other pool can take the task', () => {
  const plans = { claude: [used(86)], gemini: [used(10), used(90, 'week')] }
  expect(() => route('implement', 'medium', plans, [])).toThrow('15%')
  expect(() => route('long_horizon', 'large', { claude: claudeAtOnePercent }, [])).toThrow('80%')
  expect(() => route('explore', 'small', { claude: claudeAtOnePercent }, [])).toThrow('5%')
})

test('a signed-in pool with unknown quota has headroom', () => {
  const pick = route('long_horizon', 'large', { claude: claudeAtOnePercent, codex: [] }, [])
  expect(pick.harness).toBe('codex')
  expect(pick.reason).toContain('cheapest without a recent failure')
  expect(pick.reason).toContain('quota unknown')
})

test('a signed out pool is absent and no eligible route is an error', () => {
  expect(route('quick', 'small', { codex: [], gemini: [] }, []).harness).toBe('codex')
  expect(() => route('explore', 'medium', {}, [])).toThrow('No available route')
  expect(() => route('research', 'medium', { codex: [used(100)] }, [])).toThrow('No available route')
})

test('an override wins despite price, recent failure and low headroom', () => {
  const failure = { ...haikuFailure, model: 'claude-opus-5-5' }
  const pick = route('quick', 'small', { ...all, claude: claudeAtOnePercent }, [failure], failure.model, now)
  expect(pick.model).toBe(failure.model)
  expect(pick.reason).toContain('User override')
  const sol = route('implement_hard', 'large', { codex: [used(99)] }, [], 'gpt-6.2-sol', now)
  expect(sol).toMatchObject({ harness: 'codex', model: 'gpt-6.2-sol', effort: 'max' })
  const neon = route('long_horizon', 'large', { gemini: [used(99)] }, [], 'gemini-4-neon', now)
  expect(neon).toMatchObject({ harness: 'agy', model: 'gemini-4-neon', effort: 'xhigh' })
  expect(neon.reason).toContain('User override')
})

test('an override still requires availability and a signed-in pool', () => {
  expect(route('implement', 'medium', { gemini: [used(100)], '3p': [] }, [], 'agy:claude-sonnet-5-5')).toMatchObject({ harness: 'agy', model: 'claude-sonnet-5-5' })
  expect(() => route('implement', 'medium', { gemini: [] }, [], 'agy:claude-sonnet-5-5')).toThrow('No available route')
  for (const model of ['unknown', 'gemini-4-argon']) {
    expect(() => route('implement', 'small', all, [], model)).toThrow('No available route')
  }
})

test('every task and size picks a supported effort with the right price tier', () => {
  expect(new Set(catalog.routes.map(r => r.id)).size).toBe(18)
  for (const task of TASKS) for (const size of SIZES) {
    const pick = route(task, size, all, [])
    const entry = catalog.routes.find(r => r.harness === pick.harness && r.id.replace(/^agy:/, '') === pick.model)!
    expect(entry.efforts).toContain(pick.effort)
  }
  expect(route('implement', 'large', all, [], 'gpt-6.2-sol').reason).toContain('$1.320')
})

test('agy routes clamp to the efforts agy accepts and every eligible route picks a listed effort', () => {
  expect(route('implement_hard', 'large', { '3p': [] }, [], 'agy:claude-opus-5-5')).toMatchObject({ harness: 'agy', model: 'claude-opus-5-5', effort: 'high' })
  expect(route('long_horizon', 'large', { '3p': [] }, [])).toMatchObject({ harness: 'agy', model: 'claude-sonnet-5-5', effort: 'high' })
  expect(catalog.routes.filter(r => r.harness === 'agy').every(r => !r.efforts.includes('max'))).toBe(true)
  for (const entry of catalog.routes) {
    if (entry.available === false) continue
    for (const task of TASKS) for (const size of SIZES) {
      const { effort } = route(task, size, all, [], entry.id)
      expect(entry.efforts).toContain(effort)
      if (entry.quota === '3p') expect(['low', 'medium', 'high']).toContain(effort)
    }
  }
})

test('a quota error uses a harness reset ahead of stale usage data and releases only its own pool', () => {
  const model = 'agy:claude-opus-5-5'
  const reset = now + 60_000
  const plans = { ...all, '3p': [{ ...used(75), resets_at: new Date(reset + 60_000).toISOString() }] }
  expect(quotaReset(model, plans, 'Individual quota reached. Retry in 60 seconds', now)).toBe(reset)
  expect(quotaReset(model, plans, `Quota reached. Resets at ${new Date(reset).toISOString()}`, now)).toBe(reset)
  const failure = { ...haikuFailure, model, at: now, quotaUntil: reset }
  expect(() => route('implement', 'small', plans, [failure], 'agy:claude-sonnet-5-5', now)).toThrow('No available route')
  expect(route('implement', 'small', plans, [failure], 'claude-opus-5-5', now).harness).toBe('claude')
  expect(route('quick', 'small', plans, [failure], model, reset).harness).toBe('agy')
})

test('an unreported quota stays exhausted until a reset is observed', () => {
  const failure = { ...haikuFailure, at: now, quotaUntil: null }
  expect(() => route('review', 'small', { claude: [] }, [failure], undefined, now)).toThrow()
  const reset = now + 60_000
  const plans = { claude: [{ ...used(100), resets_at: new Date(reset).toISOString() }] }
  expect(route('quick', 'small', plans, [failure], undefined, reset).model).toBe(failure.model)
  const next = { claude: [{ ...used(5), resets_at: new Date(reset + 5 * 3600_000).toISOString() }] }
  expect(route('quick', 'small', next, [failure], undefined, reset + 1).model).toBe(failure.model)
})
