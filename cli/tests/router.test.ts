import { expect, test } from 'bun:test'
import catalog from '../models.json'
import { route, SIZES, TASKS } from '../router'

const all = { claude: [], codex: [], gemini: [], '3p': [] }
const used = (used: number, window: '5h' | 'week' = '5h') => ({ plan: 'ChatGPT', window, used, resets_at: null })

test('quick work uses cheap models at low effort, with fit breaking a price tie', () => {
  expect(route('quick', 'small', all)).toMatchObject({ harness: 'codex', model: 'gpt-6-luna', effort: 'low' })
  expect(route('quick', 'small', { claude: [] }).model).toBe('claude-haiku-5-5')
  expect(route('quick', 'small', { gemini: [] }).model).toBe('gemini-helium')
  expect(route('quick', 'large', { codex: [] }).model).toBe('gpt-6.2-sol')
})

test('hard work needs preferred fit and effort grows with size within the model limits', () => {
  expect(route('implement_hard', 'medium', { claude: [] })).toMatchObject({ model: 'claude-opus-5-5', effort: 'xhigh' })
  expect(route('implement_hard', 'small', { codex: [] })).toMatchObject({ model: 'gpt-6.3-astra', effort: 'high' })
  expect(route('implement_hard', 'large', { codex: [] })).toMatchObject({ model: 'gpt-6.3-astra', effort: 'max' })
  expect(route('implement_hard', 'large', all)).toMatchObject({ harness: 'agy', model: 'gemini-4-neon', effort: 'xhigh' })
  expect(route('long_horizon', 'large', { gemini: [] })).toMatchObject({ model: 'gemini-4-carbon', effort: 'high' })
})

test('either exhausted window rules out the subscription, and a tight one raises its relative cost', () => {
  for (const window of ['5h', 'week'] as const) {
    const plans = { ...all, codex: [used(3), used(100, window)] }
    expect(route('quick', 'small', plans).model).toBe('claude-haiku-5-5')
    expect(() => route('quick', 'small', plans, 'gpt-6-luna')).toThrow('No available route')
  }
  expect(route('quick', 'small', { ...all, codex: [used(90)] }).harness).toBe('claude')
  expect(route('quick', 'small', { codex: [used(20), used(82, 'week')] }).reason).toContain('18% left')
})

test('a signed out harness is absent and no eligible route is an error', () => {
  expect(route('quick', 'small', { claude: [], gemini: [] }).harness).toBe('claude')
  expect(() => route('explore', 'medium', {})).toThrow('No available route')
  expect(() => route('research', 'medium', { codex: [used(100)] })).toThrow('No available route')
})

test('an override fixes the route but cannot bypass availability, light-only or quality rules', () => {
  expect(route('implement', 'medium', all, 'gpt-6.2-sol').reason).toContain('User override')
  expect(route('implement', 'medium', { gemini: [used(100)], '3p': [] }, 'agy:claude-sonnet-5-5')).toMatchObject({ harness: 'agy', model: 'claude-sonnet-5-5' })
  expect(() => route('implement', 'medium', { gemini: [] }, 'agy:claude-sonnet-5-5')).toThrow('No available route')
  for (const model of ['unknown', 'gemini-4-argon', 'gpt-6-luna', 'claude-haiku-5-5', 'claude-sonnet-5']) {
    expect(() => route('implement', 'small', all, model)).toThrow('No available route')
  }
  expect(() => route('quick', 'large', all, 'gpt-6-luna')).toThrow('No available route')
  expect(() => route('implement_hard', 'large', all, 'gpt-6.2-sol')).toThrow('No available route')
})

test('every task and size picks a supported effort with the right price tier', () => {
  expect(new Set(catalog.routes.map(r => r.id)).size).toBe(18)
  for (const task of TASKS) for (const size of SIZES) {
    const pick = route(task, size, all)
    const entry = catalog.routes.find(r => r.harness === pick.harness && r.id.replace(/^agy:/, '') === pick.model)!
    expect(entry.efforts).toContain(pick.effort)
    expect(entry.fit[task]).toBeGreaterThanOrEqual(4)
  }
  expect(route('implement', 'large', all, 'gpt-6.2-sol').reason).toContain('$1.320')
})

test('agy routes clamp to the efforts agy accepts and every eligible route picks a listed effort', () => {
  expect(route('implement_hard', 'large', { '3p': [] })).toMatchObject({ harness: 'agy', model: 'claude-opus-5-5', effort: 'high' })
  expect(route('long_horizon', 'large', { '3p': [] })).toMatchObject({ harness: 'agy', model: 'claude-sonnet-5-5', effort: 'high' })
  expect(catalog.routes.filter(r => r.harness === 'agy').every(r => !r.efforts.includes('max'))).toBe(true)
  for (const entry of catalog.routes) {
    if (entry.available === false) continue
    for (const task of TASKS) for (const size of SIZES) {
      const floor = task === 'implement_hard' || task === 'long_horizon' ? 5 : 4
      if (entry.fit[task] < floor || (entry.lightOnly && (task !== 'quick' || size === 'large'))) continue
      expect(entry.efforts).toContain(route(task, size, all, entry.id).effort)
    }
  }
})
