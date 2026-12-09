import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { collectBlockIds } from '@campusos/module-framework'
import { pages } from './pages'

const fixtures = [{ enquiries: [], p227_applications_by_status: [] }, { enquiries: [] }]
const listed = (JSON.parse(readFileSync(new URL('../../module-framework/block-ids.json', import.meta.url), 'utf8')) as Record<string, string[]>).admissions ?? []

test('admissions exposes its landing chart id and the committed list holds exactly the shipped ids', () => {
  const ids = collectBlockIds('admissions', pages, fixtures).map((i) => i.split(':')[1]!)
  assert.deepEqual([...ids].sort(), ['applications-by-status'])
  assert.deepEqual([...listed].sort(), [...ids].sort())
})
