import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { collectBlockIds } from '@campusos/module-framework'
import { pages } from './pages'

const fixtures = [{ p227_posted_by_term: [] }, {}]
const listed = (JSON.parse(readFileSync(new URL('../../module-framework/block-ids.json', import.meta.url), 'utf8')) as Record<string, string[]>).fees ?? []

test('fees exposes its landing chart id and the committed list holds exactly the shipped ids', () => {
  const ids = collectBlockIds('fees', pages, fixtures).map((i) => i.split(':')[1]!)
  assert.deepEqual([...ids].sort(), ['posted-by-term'])
  assert.deepEqual([...listed].sort(), [...ids].sort())
})
