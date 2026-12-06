import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { BLOCK_ID, collectBlockIds } from '@campusos/module-framework'
import { pages } from './pages'

const base = { office: true, admin: true, query: {}, counts: {}, months: [], rows: [], singleOfficer: 'true', fiscalYear: '2026-27', on: '2026-10-05',
  cashPaise: 0, receivablePaise: 0, payablePaise: 0 }
const fixtures = [{ ...base, surplusPaise: 100 }, { ...base, surplusPaise: -100 }]
const listed = (JSON.parse(readFileSync(new URL('../../module-framework/block-ids.json', import.meta.url), 'utf8')) as Record<string, string[]>).finance ?? []

test('finance exposes the planned block ids, stable across the surplus label flip', () => {
  const ids = collectBlockIds('finance', pages, fixtures)
  assert.deepEqual([...ids].sort(), [
    'finance:cash', 'finance:income-expenditure', 'finance:owe', 'finance:owed', 'finance:surplus',
    'finance:waiting-bank-lines', 'finance:waiting-bills-due', 'finance:waiting-depreciation', 'finance:waiting-draft-invoices',
    'finance:waiting-overdue-customers', 'finance:waiting-recurring', 'finance:waiting-reorder', 'finance:waiting-store-requests',
  ].sort())
  assert.equal(new Set(ids).size, ids.length, 'unique across all pages')
  for (const id of ids) assert.match(id.split(':')[1]!, BLOCK_ID)
  for (const f of fixtures) assert.ok(collectBlockIds('finance', pages, [f]).includes('finance:surplus'), 'surplus in both variants')
})

test('the committed list holds exactly the shipped ids (an id is never removed or renamed)', () => {
  assert.deepEqual([...listed].sort(), collectBlockIds('finance', pages, fixtures).map(i => i.split(':')[1]!).sort())
})
