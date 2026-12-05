/**
 * The committed block-id list (P2-26): every module named in it exists and has its own id test,
 * every id has the shape the dashboard accepts, and none is repeated.
 *   node --import ./packages/db/node_modules/tsx/dist/loader.mjs --test scripts/block-ids.test.ts
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { test } from 'node:test'

const root = resolve(import.meta.dirname, '..')
const list = JSON.parse(readFileSync(join(root, 'packages', 'module-framework', 'block-ids.json'), 'utf8')) as Record<string, string[]>

test('every listed module has its own block-ids test, and every id is well formed and unique', () => {
  assert.ok(Object.keys(list).length >= 2, 'finance and hr at least')
  for (const [moduleId, ids] of Object.entries(list)) {
    assert.ok(existsSync(join(root, 'packages', 'modules', moduleId, 'block-ids.test.ts')), `${moduleId}: block-ids.test.ts`)
    assert.equal(new Set(ids).size, ids.length, `${moduleId}: duplicate id`)
    assert.deepEqual([...ids].sort(), ids, `${moduleId}: keep the list sorted`)
    for (const id of ids) assert.match(id, /^[a-z][a-z0-9-]{0,39}$/)
  }
})
