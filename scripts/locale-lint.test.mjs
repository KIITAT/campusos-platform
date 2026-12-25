import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'

const SCRIPT = resolve(import.meta.dirname, 'locale-lint.mjs')

/** A throwaway repository. The script reads what `git ls-files` names, so every file is added to the index. */
function repo(t) {
  const root = mkdtempSync(join(tmpdir(), 'locale-lint-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  execFileSync('git', ['init', '-q'], { cwd: root })
  const put = (path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
    execFileSync('git', ['add', '-f', path], { cwd: root })
  }
  put('scripts/locale-lint.baseline.json', '{}\n')
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, '--root', root, ...args], { encoding: 'utf8' })
  const baseline = () => JSON.parse(readFileSync(join(root, 'scripts/locale-lint.baseline.json'), 'utf8'))
  return { put, run, baseline }
}

/** One planted line of each kind. */
const LINES = {
  zone: "const tz = 'Asia/Kolkata'",
  'utc-day': 'const d = x.createdAt.toISOString().slice(0, 10)',
  'local-parts': 'const y = new Date().getFullYear()',
  'sql-today': 'select current_date',
  rupee: 'const label = `INR ${amount}`',
  locale: "n.toLocaleString('en-IN')",
  lakh: "const unit = 'lakh'",
  'minor-units': 'const minorUnits = 2',
}

test('a new fixed value fails, one kind at a time', t => {
  for (const [rule, line] of Object.entries(LINES)) {
    const r = repo(t)
    r.put('src/a.ts', `export const ok = 1\n${line}\n`)
    const out = r.run()
    assert.equal(out.status, 1, rule)
    assert.match(out.stderr, new RegExp(`src/a\\.ts: ${rule} 0 -> 1`), rule)
  }
})

test('a line with a reason of 5 characters or more is not counted, a shorter one is', t => {
  const r = repo(t)
  r.put('src/a.ts', `const tz = 'Asia/Kolkata' // locale-ok: India's own return form\n`)
  assert.equal(r.run().status, 0)
  r.put('src/a.ts', `const tz = 'Asia/Kolkata' // locale-ok: x\n`)
  assert.equal(r.run().status, 1)
})

test('the baseline only shrinks', t => {
  const r = repo(t)
  r.put('src/a.ts', `${LINES.zone}\n${LINES.zone}\n`)
  assert.equal(r.run('--write').status, 0)
  assert.deepEqual(r.baseline(), { 'src/a.ts': { zone: 2 } })
  assert.equal(r.run().status, 0)
  r.put('src/a.ts', `${LINES.zone}\n`)
  const lower = r.run()
  assert.equal(lower.status, 1)
  assert.match(lower.stderr, /src\/a\.ts: zone 2 -> 1/)
  assert.equal(r.run('--write').status, 0)
  assert.equal(r.run().status, 0)
})

test('tests, fixtures, migration metadata and other files are not read', t => {
  const r = repo(t)
  for (const path of ['src/a.test.ts', 'tests/a.ts', 'src/test/a.ts', 'src/fixtures/a.sql', 'e2e/a.ts', 'load/a.js',
    'db/migrations/meta/a.js', 'README.md', 'data.json', 'scripts/locale-lint.mjs']) r.put(path, `${LINES.zone}\n`)
  assert.equal(r.run().status, 0)
  r.put('src/b.sql', 'select now()::date;\n')
  assert.equal(r.run().status, 1)
})
