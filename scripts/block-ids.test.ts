/**
 * The committed block-id list (P2-26): every module named in it exists and has its own id test,
 * every id has the shape the dashboard accepts, and none is repeated.
 *   node --import ./packages/db/node_modules/tsx/dist/loader.mjs --test scripts/block-ids.test.ts
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { assertGrowOnly } from '../packages/module-framework/src/block-ids'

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

// TODO(P2-27): compare with origin/main once P2-26 has merged; until then the P2-26 branch is the released registry.
const BASE_REF = process.env.CAMPUSOS_BLOCK_IDS_BASE ?? 'feat/P2-26'

test('the registry only grows against the released one (NEW-573)', () => {
  let base: Record<string, string[]>
  try {
    base = JSON.parse(execFileSync('git', ['show', `${BASE_REF}:packages/module-framework/block-ids.json`], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }))
  } catch {
    throw new Error(`block-ids comparison base ${BASE_REF} is missing: fetch it or set CAMPUSOS_BLOCK_IDS_BASE`)
  }
  assertGrowOnly(list, base)
})
