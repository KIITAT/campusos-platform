import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// NEW-2777: which commit ci-verify-archives.sh compares against when the event names none. The real script runs in a
// throwaway repository; its first `node` command is a stub that stops it once the base has been printed.

const script = join(import.meta.dirname, 'ci-verify-archives.sh')
const root = mkdtempSync(join(tmpdir(), 'verify-base-'))
after(() => rmSync(root, { recursive: true, force: true }))

writeFileSync(join(root, 'node'), '#!/bin/sh\nexit 1\n')
chmodSync(join(root, 'node'), 0o755)

const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.test', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.test' }
const origin = join(root, 'origin')
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
const commit = (message) => {
  git(origin, 'commit', '--allow-empty', '-m', message)
  return git(origin, 'rev-parse', 'HEAD')
}

execFileSync('git', ['init', '-q', '-b', 'main', origin])
commit('first')
git(origin, 'tag', 'v0.1.0')
const released = commit('second')
git(origin, 'tag', '-a', 'v0.2.0', '-m', 'v0.2.0')
git(origin, 'switch', '-q', '-c', 'patch')
commit('patch')
git(origin, 'switch', '-q', 'main')
const main = commit('main moves on')
git(origin, 'switch', '-q', '-c', 'feature')
commit('feature')

/** The base the script names for `ref`, checked out in a full clone. */
function base(ref) {
  const clone = mkdtempSync(join(root, 'clone-'))
  git(root, 'clone', '-q', origin, clone)
  git(clone, 'checkout', '-q', '--detach', ref)
  const run = spawnSync('bash', [script], { cwd: clone, encoding: 'utf8', env: { ...env, CI_BASE_SHA: '', PATH: `${root}:${process.env.PATH}` } })
  return /archive comparison base: ([0-9a-f]{40})/.exec(run.stdout)?.[1] ?? run.stderr
}

test('a branch that contains main is compared with main', () => {
  assert.equal(base('origin/feature'), main)
  assert.equal(base('origin/main'), main)
})

test('a branch without main is compared with the last release before it', () => {
  assert.equal(base('origin/patch'), released)
})

test('the tagged commit of a side branch is compared with the release before its own tag', () => {
  git(origin, 'tag', 'v0.2.1', 'patch')
  assert.equal(base('v0.2.1'), released)
})
