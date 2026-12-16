import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import * as archiveVersionGate from './archive-version-gate.mjs'

test('the archive gate picks the highest release tag by version across branches', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'archive-release-tags-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
  const commit = (message) => git(
    '-c', 'user.name=Test', '-c', 'user.email=test@example.com',
    '-c', 'commit.gpgsign=false', 'commit', '--quiet', '--allow-empty', '-m', message,
  )

  git('init', '--quiet', '--initial-branch=main')
  commit('main')
  git('tag', '--no-sign', 'v0.9.0')
  git('checkout', '--quiet', '-b', 'shipped')
  commit('shipped release')
  git('tag', '--no-sign', 'v0.10.0')
  git('tag', '--no-sign', 'v0.2.0')
  git('tag', '--no-sign', 'v0.11.0-rc.1')
  git('tag', '--no-sign', 'v0.10.0-beta.1')
  git('checkout', '--quiet', 'main')

  assert.equal(git('describe', '--tags', '--abbrev=0'), 'v0.9.0')
  assert.equal(archiveVersionGate.latestReleaseTag(cwd), 'v0.10.0')
  assert.equal(archiveVersionGate.latestReleaseTag(cwd, 'v0.10.0'), 'v0.9.0')
  git('tag', '-d', 'v0.9.0', 'v0.10.0', 'v0.2.0')
  git('tag', '--no-sign', 'unrelated')
  assert.equal(archiveVersionGate.latestReleaseTag(cwd), undefined)
})
