import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { collectBlockIds } from '@campusos/module-framework'
import { pages } from './pages'

const base = { out: 0, late: 0, loanDays: 14, finePerDay: '0', loans: [] }
const fixtures = [{ ...base, p227_circulation_by_week: [] }, base]
const listed = (JSON.parse(readFileSync(new URL('../../module-framework/block-ids.json', import.meta.url), 'utf8')) as Record<string, string[]>).library ?? []

test('library exposes its landing chart id and the committed list holds exactly the shipped ids', () => {
  const ids = collectBlockIds('library', pages, fixtures).map((i) => i.split(':')[1]!)
  assert.deepEqual([...ids].sort(), ['circulation-by-week'])
  assert.deepEqual([...listed].sort(), [...ids].sort())
})
