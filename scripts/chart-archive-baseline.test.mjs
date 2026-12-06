import { Buffer } from 'node:buffer'
import assert from 'node:assert/strict'
import test from 'node:test'
import { compareArchiveMembers, hashArchiveMembers } from './chart-archive-baseline.mjs'

const moduleSnapshot = (version, members) => ({ version, members })

test('hashes the uncompressed bytes of every shipped member', () => {
  const files = new Map([
    ['plugin.json', Buffer.from('{"manifest":{"version":"1.2.0"}}')],
    ['server.mjs', Buffer.from('export {}\n')],
    ['migrations/0000_example.sql', Buffer.from('select 1;\n')],
  ])
  const snapshot = hashArchiveMembers([...files.keys()], (name) => files.get(name))
  assert.equal(snapshot.version, '1.2.0')
  assert.deepEqual(Object.keys(snapshot.members).sort(), [...files.keys()].sort())
  assert.match(snapshot.members['server.mjs'], /^[0-9a-f]{64}$/)
  assert.notEqual(snapshot.members['server.mjs'], snapshot.members['plugin.json'])
})

test('requires a higher version for changed, added and removed members', () => {
  const before = {
    finance: moduleSnapshot('0.26.0', {
      'plugin.json': 'manifest',
      'server.mjs': 'server',
      'migrations/0018_old.sql': 'old',
    }),
    reports: moduleSnapshot('0.11.0', { 'server.mjs': 'schema' }),
  }
  const after = {
    finance: moduleSnapshot('0.26.0', {
      'plugin.json': 'manifest',
      'server.mjs': 'changed',
      'migrations/0019_new.sql': 'new',
    }),
    reports: moduleSnapshot('0.10.9', { 'server.mjs': 'new schema' }),
  }
  const changes = compareArchiveMembers(before, after)
  assert.deepEqual(changes.map(({ id, members, versionOk }) => ({ id, members, versionOk })), [
    { id: 'finance', members: ['migrations/0018_old.sql', 'migrations/0019_new.sql', 'server.mjs'], versionOk: false },
    { id: 'reports', members: ['server.mjs'], versionOk: false },
  ])
  after.finance.version = '0.27.0'
  after.reports.version = '0.12.0'
  assert.ok(compareArchiveMembers(before, after).every(({ versionOk }) => versionOk))
})

test('reports a missing module and accepts a new Charts archive', () => {
  const before = { finance: moduleSnapshot('0.26.0', { 'server.mjs': 'server' }) }
  const after = { charts: moduleSnapshot('0.1.0', { 'server.mjs': 'charts' }) }
  assert.deepEqual(compareArchiveMembers(before, after).map(({ id, versionOk }) => [id, versionOk]), [
    ['charts', true],
    ['finance', false],
  ])
})
