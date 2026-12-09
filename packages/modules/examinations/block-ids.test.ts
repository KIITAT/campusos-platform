import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { collectBlockIds } from '@campusos/module-framework'
import { pages } from './pages'

const base = { offerings: [], exams: [], entries: [], reviews: [], olderReviews: [], roomOptions: [], examOptions: [], unpublished: [], published: [] }
const fixtures = [{ ...base, p227_exams_by_kind: [] }, base]
const listed = (JSON.parse(readFileSync(new URL('../../module-framework/block-ids.json', import.meta.url), 'utf8')) as Record<string, string[]>).examinations ?? []

test('examinations exposes its landing chart id and the committed list holds exactly the shipped ids', () => {
  const ids = collectBlockIds('examinations', pages, fixtures).map((i) => i.split(':')[1]!)
  assert.deepEqual([...ids].sort(), ['exams-by-kind'])
  assert.deepEqual([...listed].sort(), [...ids].sort())
})
