import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { BLOCK_ID, collectBlockIds } from '@campusos/module-framework'
import { pages } from './pages'

const data = { figures: { open: 1, given: 2, owed: 5 }, windows: [], formOptions: [], termOptions: [] }
const listed = (JSON.parse(readFileSync(new URL('../../module-framework/block-ids.json', import.meta.url), 'utf8')) as Record<string, string[]>).feedback ?? []

test('feedback exposes the planned block ids on its landing page', () => {
  const ids = collectBlockIds('feedback', pages, [data])
  assert.deepEqual([...ids].sort(), ['feedback:given-in-open-windows', 'feedback:still-owed', 'feedback:windows-open'])
  assert.equal(new Set(ids).size, ids.length)
  for (const id of ids) assert.match(id.split(':')[1]!, BLOCK_ID)
})

test('the committed list holds exactly the shipped ids (an id is never removed or renamed)', () => {
  assert.deepEqual([...listed].sort(), collectBlockIds('feedback', pages, [data]).map(i => i.split(':')[1]!).sort())
})
