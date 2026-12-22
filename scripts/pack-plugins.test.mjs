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
    ['@campusos/db', '5f276a007b0350a29fb8bef92913113b6baacd98352dfb05e19857a1b0734c9c'],
    ['@campusos/module-framework', '261364d8ee94d5a17b0609ba1407db0a27bd230e4fb50ceda37cb6c07d4eb9e2'],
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
