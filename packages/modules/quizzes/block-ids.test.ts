import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { BLOCK_ID, collectBlockIds } from '@campusos/module-framework'
import { pages } from './pages'

const data = { counts: { drafts: 1, open: 2, submissions: 3 }, quizzes: [], offeringOptions: [] }
const listed = (JSON.parse(readFileSync(new URL('../../module-framework/block-ids.json', import.meta.url), 'utf8')) as Record<string, string[]>).quizzes ?? []

test('quizzes exposes the planned block ids on its landing page', () => {
  const ids = collectBlockIds('quizzes', pages, [data])
  assert.deepEqual([...ids].sort(), ['quizzes:drafts', 'quizzes:open-now', 'quizzes:students-who-took-one'])
  assert.equal(new Set(ids).size, ids.length)
  for (const id of ids) assert.match(id.split(':')[1]!, BLOCK_ID)
})

test('the committed list holds exactly the shipped ids (an id is never removed or renamed)', () => {
  assert.deepEqual([...listed].sort(), collectBlockIds('quizzes', pages, [data]).map(i => i.split(':')[1]!).sort())
})
