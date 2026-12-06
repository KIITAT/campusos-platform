import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { BLOCK_ID, collectBlockIds } from '@campusos/module-framework'
import { pages } from './pages'

const data = { totals: { frameworks: 1, skills: 2, students: 3 }, frameworks: [], coverage: [], scaleTop: 3 }
const listed = (JSON.parse(readFileSync(new URL('../../module-framework/block-ids.json', import.meta.url), 'utf8')) as Record<string, string[]>).skills ?? []

test('skills exposes the planned block ids on its landing page', () => {
  const ids = collectBlockIds('skills', pages, [data])
  assert.deepEqual([...ids].sort(), ['skills:average-level', 'skills:frameworks', 'skills:live-skills', 'skills:students-judged'])
  assert.equal(new Set(ids).size, ids.length)
  for (const id of ids) assert.match(id.split(':')[1]!, BLOCK_ID)
})

test('the committed list holds exactly the shipped ids (an id is never removed or renamed)', () => {
  assert.deepEqual([...listed].sort(), collectBlockIds('skills', pages, [data]).map(i => i.split(':')[1]!).sort())
})
