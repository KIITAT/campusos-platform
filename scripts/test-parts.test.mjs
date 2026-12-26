import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { PARTS, problems, workspacePackages } from './test-parts.mjs'

const all = workspacePackages()
const cli = (...args) => spawnSync(process.execPath, ['scripts/test-parts.mjs', ...args], { encoding: 'utf8' })

test('every workspace package is in exactly one part', () => {
  assert.ok(all.includes('@campusos/db') && all.includes('@campusos/module-fees'))
  assert.deepEqual(problems(PARTS, all, PARTS.length), [])
  assert.deepEqual(PARTS.flat().sort(), [...all].sort())
})

test('a package in no part, in two parts, or gone from the tree is refused', () => {
  assert.match(problems(PARTS, [...all, '@campusos/module-new'], PARTS.length).join(), /module-new is in no part/)
  assert.match(problems([...PARTS.slice(0, -1), [...PARTS.at(-1), PARTS[0][0]]], all, PARTS.length).join(), /is in 2 parts/)
  assert.match(problems(PARTS, all.filter((n) => n !== PARTS[0][0]), PARTS.length).join(), /is not in the workspace/)
})

test('a matrix with another number of parts is refused, so no part is left unrun', () => {
  assert.match(problems(PARTS, all, PARTS.length - 1).join(), /parts/)
  assert.equal(cli('1', String(PARTS.length - 1)).status, 1)
  assert.equal(cli(String(PARTS.length + 1), String(PARTS.length)).status, 1)
})

test('a part prints one turbo filter for each of its packages', () => {
  const run = cli('2', String(PARTS.length))
  assert.equal(run.status, 0, run.stderr)
  assert.deepEqual(run.stdout.trim().split(' '), PARTS[1].map((n) => `--filter=${n}`))
})

test('ci.yml runs every part, and platform-tests passes only when all of them did', () => {
  const ci = readFileSync('.github/workflows/ci.yml', 'utf8')
  assert.match(ci, new RegExp(`part: \\[${PARTS.map((_, i) => i + 1).join(', ')}\\]`))
  const gate = ci.match(/^ {2}platform-tests:\n(?: {4}.*\n|\n)+/m)?.[0] ?? ''
  assert.match(gate, /needs: platform-test-parts\n/)
  assert.match(gate, /if: always\(\)\n/)
  assert.match(gate, /needs\.platform-test-parts\.result \}\}" = success/)
})
