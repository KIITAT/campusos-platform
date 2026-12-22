// P1-10d (REL-06): a packed module takes the shared libraries from its host.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { exportNames, RESOLVE_DIR } from './host-libs.mjs'

const ROOT = resolve(import.meta.dirname, '..')

test('the host API 1 framework and DB shims keep their published value exports', async () => {
  for (const [specifier, expected] of [
    ['@campusos/db', '36732633693025498584e096ea8cb080ddcbb276e3e1662d79c8a8d7465ac35a'],
    ['@campusos/module-framework', 'f87c6305cc66a04af4a1ed9989af5f55dbffa1956452be14a625cc593e94e6f7'],
  ]) {
    const names = (await exportNames(specifier, RESOLVE_DIR)).sort()
    assert.equal(createHash('sha256').update(JSON.stringify(names)).digest('hex'), expected, specifier)
  }
})

test('the payments archive carries no fake gateway (P2-20)', () => {
  execFileSync('pnpm', ['pack:plugins'], { cwd: ROOT, stdio: 'ignore', shell: true })
  const dir = join(ROOT, 'dist', 'plugins', 'payments')
  for (const file of readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile())) {
    assert.doesNotMatch(readFileSync(join(file.parentPath, file.name), 'utf8'), /campusos-fake-gateway|fake\.invalid/, file.name)
  }
})

test('a packed module carries no copy of the shared libraries (REL-06)', async () => {
  execFileSync('pnpm', ['pack:plugins'], { cwd: ROOT, stdio: 'ignore', shell: true })
  const file = join(ROOT, 'dist', 'plugins', 'notices', 'server.mjs')
  const src = readFileSync(file, 'utf8')
  assert.ok(!src.includes('function drizzle('), 'drizzle is bundled')
  assert.ok(!src.includes('class PgDialect'), 'drizzle PgDialect is bundled')
  assert.ok(!/class ZodType|\$constructor\("ZodType"/.test(src), 'zod is bundled')
  assert.ok(src.includes('__campusosHost'), 'no host shim')

  delete globalThis.__campusosHost
  await assert.rejects(
    import(pathToFileURL(file).href + '?nohost'),
    /this module needs a CampusOS host that provides its libraries \(host API 1\)/,
  )
})
