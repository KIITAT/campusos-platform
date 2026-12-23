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
    const server = execFileSync('tar', ['-xzOf', file, 'server.mjs'], { cwd: dist, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
    for (const m of server.matchAll(/major:\s*4,\s*minor:\s*(\d+),\s*patch:\s*(\d+)/g)) {
      assert.ok(atLeastFixed(`4.${m[1]}.${m[2]}`), `${file} bundles zod 4.${m[1]}.${m[2]}`)
    }
  }
})

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { gate } from './archive-version-gate.mjs'
import { snapshotDirectory } from './chart-archive-baseline.mjs'

/** An unpacked archive directory: plugin.json (with its version), server.mjs and one migration. */
function fixture(root, id, version, body, stamp = '0.1.0') {
  const dir = join(root, id)
  mkdirSync(join(dir, 'migrations'), { recursive: true })
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify({ version: stamp, manifest: { id, version }, files: {} }))
  writeFileSync(join(dir, 'server.mjs'), body)
  writeFileSync(join(dir, 'migrations', '0000_init.sql'), 'select 1;\n')
}
const tmp = () => mkdtempSync(join(tmpdir(), 'archive-gate-'))

test('archive gate ignores only the pack-time version stamp in plugin.json', () => {
  const base = tmp(); const cand = tmp()
  try {
    for (const id of ['alpha', 'beta']) {
      fixture(base, id, '1.0.0', 'export {}\n')
      fixture(cand, id, '1.0.0', 'export {}\n', '0.0.0-ci')
    }
    assert.deepEqual(gate(snapshotDirectory(base), snapshotDirectory(cand)), {
      failures: [], unchanged: ['alpha', 'beta'], changed: [],
    })

    writeFileSync(join(cand, 'beta', 'plugin.json'), JSON.stringify({
      version: '0.0.0-ci', manifest: { id: 'beta', version: '1.0.0' }, files: {}, endpoints: ['GET /beta'],
    }))
    assert.deepEqual(gate(snapshotDirectory(base), snapshotDirectory(cand)).failures, [
      'beta: plugin.json changed but version 1.0.0 was not raised',
    ])
  } finally { rmSync(base, { recursive: true, force: true }); rmSync(cand, { recursive: true, force: true }) }
})

test('archive gate fails any changed body released under the same version', () => {
  const base = tmp(); const cand = tmp()
  try {
    fixture(base, 'alpha', '1.0.0', 'export const a = 1\n'); fixture(cand, 'alpha', '1.0.0', 'export const a = 2\n', '0.0.0-ci')
    fixture(base, 'beta', '2.0.0', 'export {}\n'); fixture(cand, 'beta', '2.0.0', 'export {}\n')
    const result = gate(snapshotDirectory(base), snapshotDirectory(cand))
    assert.deepEqual(result.failures, ['alpha: server.mjs changed but version 1.0.0 was not raised'])
    assert.deepEqual(result.unchanged, ['beta'])
  } finally { rmSync(base, { recursive: true, force: true }); rmSync(cand, { recursive: true, force: true }) }
})

test('changed archive <id> must advance its immutable version', () => {
  const base = tmp(); const cand = tmp()
  try {
    fixture(base, 'gamma', '1.4.0', 'export const g = 1\n')
    // Previous version with changed bytes fails; a higher patch passes; an older version fails.
    for (const [version, ok] of [['1.4.0', false], ['1.4.1', true], ['1.3.9', false]]) {
      rmSync(join(cand, 'gamma'), { recursive: true, force: true })
      fixture(cand, 'gamma', version, 'export const g = 2\n')
      const { failures } = gate(snapshotDirectory(base), snapshotDirectory(cand))
      assert.equal(failures.length === 0, ok, `${version}: ${failures.join('; ')}`)
    }
    // A removed module and a scope that names an unknown module are refused.
    assert.ok(gate(snapshotDirectory(base), {}).failures[0].startsWith('gamma: '))
    assert.throws(() => gate(snapshotDirectory(base), snapshotDirectory(cand), { scope: ['nope'] }), /unknown module nope/)
    // The scope limits the comparison to the modules named.
    rmSync(join(cand, 'gamma'), { recursive: true, force: true }); fixture(cand, 'gamma', '1.4.1', 'export const g = 2'+String.fromCharCode(10))
    fixture(base, 'delta', '1.0.0', 'x\n'); fixture(cand, 'delta', '1.0.0', 'y\n')
    assert.deepEqual(gate(snapshotDirectory(base), snapshotDirectory(cand), { scope: ['gamma'] }).failures, [])
  } finally { rmSync(base, { recursive: true, force: true }); rmSync(cand, { recursive: true, force: true }) }
})

// Real pair: the baseline archives of the last shipped state against the candidate just packed.
const baselineDir = process.env.CAMPUSOS_ARCHIVE_BASELINE
test('every changed packed archive advances its version against the baseline', { skip: baselineDir ? false : 'set CAMPUSOS_ARCHIVE_BASELINE to the baseline dist/plugins' }, () => {
  const scope = (process.env.CAMPUSOS_ARCHIVE_SCOPE ?? '').split(',').map((s) => s.trim()).filter(Boolean)
  const { failures } = gate(snapshotDirectory(baselineDir), snapshotDirectory(join(ROOT, 'dist', 'plugins')), scope.length ? { scope } : {})
  assert.deepEqual(failures, [])
})
