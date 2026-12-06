import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { BLOCK_ID, collectBlockIds } from '@campusos/module-framework'
import { pages } from './pages'
import { workQueues } from './screens/home'

const base = { office: true, admin: true, query: {}, counts: {}, months: [], rows: [], singleOfficer: 'true', fiscalYear: '2026-27', on: '2026-10-05',
  cashPaise: 0, receivablePaise: 0, payablePaise: 0 }
const fixtures = [
  { ...base, surplusPaise: 100, p227_work_queues: workQueues({ draft_invoices: 2, bills_due: 0 }) },
  { ...base, surplusPaise: -100 },
]
const listed = (JSON.parse(readFileSync(new URL('../../module-framework/block-ids.json', import.meta.url), 'utf8')) as Record<string, string[]>).finance ?? []

test('finance exposes the planned block ids, stable across the surplus label flip', () => {
  const ids = collectBlockIds('finance', pages, fixtures)
  assert.deepEqual([...ids].sort(), [
    'finance:cash', 'finance:income-expenditure', 'finance:owe', 'finance:owed', 'finance:surplus',
    'finance:waiting-bank-lines', 'finance:waiting-bills-due', 'finance:waiting-depreciation', 'finance:waiting-draft-invoices',
    'finance:waiting-overdue-customers', 'finance:waiting-recurring', 'finance:waiting-reorder', 'finance:waiting-store-requests',
    'finance:work-queues',
  ].sort())
  assert.equal(new Set(ids).size, ids.length, 'unique across all pages')
  for (const id of ids) assert.match(id.split(':')[1]!, BLOCK_ID)
  for (const f of fixtures) assert.ok(collectBlockIds('finance', pages, [f]).includes('finance:surplus'), 'surplus in both variants')
})

test('the committed list holds exactly the shipped ids (an id is never removed or renamed)', () => {
  assert.deepEqual([...listed].sort(), collectBlockIds('finance', pages, fixtures).map(i => i.split(':')[1]!).sort())
})

test('the work-queues chart lists the six queues in order, keeps a zero, and is absent without its key (NEW-590)', () => {
  const rows = workQueues({ draft_invoices: 2, bills_due: 0, extra: 9 })
  assert.deepEqual(rows, [
    { queue: 'Draft invoices', count: 2 }, { queue: 'Overdue customers', count: 0 }, { queue: 'Bills due', count: 0 },
    { queue: 'Bank lines', count: 0 }, { queue: 'Store requests', count: 0 }, { queue: 'Depreciation due', count: 0 },
  ])
  const home = pages.find((p) => p.path === '/')!
  const chart = (data: Record<string, unknown>) => home.sections({ ...base, ...data }).find((s) => s.kind === 'chart' && s.id === 'work-queues')
  assert.deepEqual(chart({ p227_work_queues: rows }), {
    kind: 'chart', id: 'work-queues', title: 'Work waiting', type: 'bar', rows: 'p227_work_queues', x: 'queue', unit: 'number',
    series: [{ key: 'count', label: 'Waiting' }], empty: 'No data for these filters.',
  })
  assert.equal(chart({}), undefined)
  assert.ok(!home.roles.includes('faculty'))
})
