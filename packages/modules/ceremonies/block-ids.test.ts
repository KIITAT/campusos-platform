import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { BLOCK_ID, collectBlockIds } from '@campusos/module-framework'
import { pages } from './pages'

const data = { totals: { upcoming: 1, cleared: 2, issued: 3 }, ceremonies: [], programOptions: [] }
const listed = (JSON.parse(readFileSync(new URL('../../module-framework/block-ids.json', import.meta.url), 'utf8')) as Record<string, string[]>).ceremonies ?? []

test('ceremonies exposes the planned block ids on its landing page', () => {
  const ids = collectBlockIds('ceremonies', pages, [data])
  assert.deepEqual([...ids].sort(), ['ceremonies:cleared-to-graduate', 'ceremonies:certificates-issued', 'ceremonies:upcoming'])
  assert.equal(new Set(ids).size, ids.length)
  for (const id of ids) assert.match(id.split(':')[1]!, BLOCK_ID)
})

test('the committed list holds exactly the shipped ids (an id is never removed or renamed)', () => {
  assert.deepEqual([...listed].sort(), collectBlockIds('ceremonies', pages, [data]).map(i => i.split(':')[1]!).sort())
})
