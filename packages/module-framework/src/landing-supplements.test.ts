import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chartDataKey, runChartBlocks } from './chart-datasets'
import type { PluginPage } from './pages'
import type { PluginActor } from './plugin'

const actor: PluginActor = { id: 'u1', role: 'institution_admin', institutionId: 'i1' }
const req = new Request('http://x/')
const page = (calls: unknown[], loadChartBlocks: PluginPage['loadChartBlocks']): PluginPage =>
  ({ path: '/', title: 't', roles: ['institution_admin'], load: async () => ({}), sections: () => [],
    loadChartBlocks: async (a, r, ids) => { calls.push(ids); return loadChartBlocks!(a, r, ids) } }) as PluginPage

test('chart data keys follow the p227 naming', () => {
  assert.equal(chartDataKey('posted-by-term'), 'p227_posted_by_term')
})

test('an empty id list skips the supplement; a page without one yields nothing', async () => {
  const calls: unknown[] = []
  const p = page(calls, async () => ({ p227_a: [1] }))
  assert.deepEqual(await runChartBlocks(p, actor, req, []), {})
  assert.equal(calls.length, 0)
  assert.deepEqual(await runChartBlocks({ ...p, loadChartBlocks: undefined }, actor, req), {})
})

test('a missing id list asks for all, and only requested keys come back', async () => {
  const calls: unknown[] = []
  const p = page(calls, async () => ({ p227_a: [1], p227_b: [2], other: 3 }))
  assert.deepEqual(await runChartBlocks(p, actor, req), { p227_a: [1], p227_b: [2] })
  assert.deepEqual(await runChartBlocks(p, actor, req, ['a', 'nope']), { p227_a: [1] })
  assert.deepEqual(calls, [undefined, ['a', 'nope']])
})

test('a failing or slow supplement is isolated', async () => {
  const bad = page([], async () => { throw new Error('boom') })
  assert.deepEqual(await runChartBlocks(bad, actor, req), {})
  const slow = page([], () => new Promise(() => {}))
  assert.deepEqual(await runChartBlocks(slow, actor, req, undefined, 20), {})
})
