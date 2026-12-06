import assert from 'node:assert/strict'
import { test } from 'node:test'
import { collectBlockIds } from './block-ids'
import { assertGrowOnly } from './grow-only'
import type { PluginPage } from './pages'

const page = (menu: string | undefined, sections: (d: Record<string, unknown>) => unknown[]): PluginPage =>
  ({ path: '/', title: 't', roles: ['institution_admin'], menu, load: async () => ({}), sections }) as unknown as PluginPage
const fig = (id: string) => ({ kind: 'figures', figures: [{ id, label: id, value: '1' }] })

test('an id repeated inside one page is refused', () => {
  const p = page('Home', () => [fig('a'), { kind: 'shortcuts', items: [{ id: 'a', label: 'a', href: '/x' }] }])
  assert.throws(() => collectBlockIds('m', [p], [{}]), /duplicate.*m:a/i)
})

test('a menu page no fixture can draw is refused, an unlisted page is skipped', () => {
  const broken = () => { throw new Error('boom') }
  assert.throws(() => collectBlockIds('m', [page('Home', broken)], [{}]), /no fixture/i)
  assert.deepEqual(collectBlockIds('m', [page(undefined, broken)], [{}]), [])
})

test('the registry only grows: a removed module or id fails with the missing refs', () => {
  const base = { m: ['a', 'b'], n: ['c'] }
  assert.doesNotThrow(() => assertGrowOnly({ m: ['a', 'b', 'z'], n: ['c'], o: ['q'] }, base))
  assert.throws(() => assertGrowOnly({ m: ['a'], n: ['c'] }, base), /m:b/)
  assert.throws(() => assertGrowOnly({ m: ['a', 'b'] }, base), /n:c/)
  assert.throws(() => assertGrowOnly({ m: ['a', 'b'], n: ['c'] }, undefined as never), /comparison base/i)
})
