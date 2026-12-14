import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { collectBlockIds } from '@campusos/module-framework'
import { pages } from './pages'

const fixtures = [{ p227_beds_by_block: [], blocks: [], rooms: [] }, { blocks: [], rooms: [] }]
const listed = (JSON.parse(readFileSync(new URL('../../module-framework/block-ids.json', import.meta.url), 'utf8')) as Record<string, string[]>).hostel ?? []

test('hostel exposes its landing chart id and the committed list holds exactly the shipped ids', () => {
  const ids = collectBlockIds('hostel', pages, fixtures).map((i) => i.split(':')[1]!)
  assert.deepEqual([...ids].sort(), ['beds-by-block'])
  assert.deepEqual([...listed].sort(), [...ids].sort())
})
