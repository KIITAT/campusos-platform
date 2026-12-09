import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import test from 'node:test'

/**
 * Production archives and the zod advisory (P1-15g.1, NEW-38, NEW-463). GHSA-mrhx-c7xc-m3w5 affects zod before
 * 4.6.6; the audit exception is gone and neither the lockfile nor a packed archive may resolve a vulnerable zod.
 */
const ROOT = resolve(import.meta.dirname, '..')
const FIXED = [4, 6, 6]
const atLeastFixed = (v) => {
  const [a, b, c] = v.split('.').map((n) => Number.parseInt(n, 10))
  const have = [a, b, c]
  for (let i = 0; i < 3; i++) if (have[i] !== FIXED[i]) return have[i] > FIXED[i]
  return true
}

test('production archive dependency inventory rejects vulnerable zod resolution', () => {
  const workspace = readFileSync(join(ROOT, 'pnpm-workspace.yaml'), 'utf8')
  assert.ok(!workspace.includes('GHSA-mrhx-c7xc-m3w5'), 'the audit exception for the zod advisory is removed')
  assert.match(workspace, /^overrides:\s*\n\s+zod:\s*4\.6\.7\s*$/m, 'zod is pinned to 4.6.7 for every workspace package')

  const lock = readFileSync(join(ROOT, 'pnpm-lock.yaml'), 'utf8')
  const resolved = [...new Set([...lock.matchAll(/(?:^|[\s'(/])zod@(\d+\.\d+\.\d+)/gm)].map((m) => m[1]))]
  assert.ok(resolved.length > 0, 'the lockfile resolves zod')
  for (const v of resolved) assert.ok(atLeastFixed(v), `the lockfile resolves zod ${v}`)

  // Packed archives: where zod is bundled (the timetable solver keeps its own copy) it carries the fixed version.
  const dist = join(ROOT, 'dist', 'plugins')
  if (!existsSync(dist)) return
  for (const file of readdirSync(dist).filter((f) => f.endsWith('.tgz'))) {
    const server = execFileSync('tar', ['-xzOf', join(dist, file), 'server.mjs'], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
    for (const m of server.matchAll(/major:\s*4,\s*minor:\s*(\d+),\s*patch:\s*(\d+)/g)) {
      assert.ok(atLeastFixed(`4.${m[1]}.${m[2]}`), `${file} bundles zod 4.${m[1]}.${m[2]}`)
    }
  }
})
