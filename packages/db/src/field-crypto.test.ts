import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { blindIndex, loadDataKeys, open, seal, type DataKeys, type FieldScope } from './field-crypto'

const K1 = Buffer.alloc(32, 1)
const K2 = Buffer.alloc(32, 2)
const ring: DataKeys = { active: 'k2', keys: new Map([['k1', K1], ['k2', K2]]) }
const scope: FieldScope = { tenantUuid: '11111111-1111-4111-8111-111111111111', table: 'auth_mfa', rowId: 'user-a', field: 'secret' }

test('envelope uses fresh nonce and binds tenant table row field and key', () => {
  const a = seal('JBSWY3DPEHPK3PXP', scope, ring)
  const b = seal('JBSWY3DPEHPK3PXP', scope, ring)
  assert.notEqual(a, b, 'a fresh nonce each time')
  assert.match(a, /^v1\.k2\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{22}$/)
  assert.equal(open(a, scope, ring), 'JBSWY3DPEHPK3PXP')
  // The empty payload is allowed.
  assert.equal(open(seal('', scope, ring), scope, ring), '')

  const refused = /^Error: field decryption failed$/
  for (const wrong of [
    { ...scope, tenantUuid: '22222222-2222-4222-8222-222222222222' },
    { ...scope, table: 'other' }, { ...scope, rowId: 'user-b' }, { ...scope, field: 'other' },
  ]) assert.throws(() => open(a, wrong, ring), refused)
  // The key id is part of what is authenticated, not only a label.
  const [v, , nonce, body, tag] = a.split('.')
  assert.throws(() => open([v, 'k1', nonce, body, tag].join('.'), scope, ring), refused)
  // Any flipped bit of nonce, ciphertext or tag, a truncation, padding or a malformed envelope refuses.
  const flip = (s: string) => (s[0] === 'A' ? 'B' : 'A') + s.slice(1)
  for (const bad of [
    [v, 'k2', flip(nonce!), body, tag], [v, 'k2', nonce, flip(body!), tag], [v, 'k2', nonce, body, flip(tag!)],
    [v, 'k2', nonce, body, tag!.slice(1)], ['v2', 'k2', nonce, body, tag], [v, 'k9', nonce, body, tag],
  ]) assert.throws(() => open(bad.join('.'), scope, ring), refused)
  for (const bad of ['', 'v1', `${a}.x`, a.replace(/\./g, ':'), `${a}=`, a.toUpperCase()]) assert.throws(() => open(bad, scope, ring), refused)
  // A retained earlier key still opens what it sealed.
  const old = seal('x', scope, { active: 'k1', keys: ring.keys })
  assert.equal(open(old, scope, ring), 'x')
  assert.throws(() => seal('x', scope, { active: 'k3', keys: ring.keys }), refused)
})

test('blind indexes match only within their equality scope', () => {
  const key = Buffer.alloc(32, 9)
  const s = { tenantUuid: scope.tenantUuid, table: 'academic_students', field: 'apaar' }
  const a = blindIndex('123456789012', s, key)
  assert.match(a, /^[0-9a-f]{64}$/)
  assert.equal(blindIndex('123456789012', s, key), a, 'deterministic within a tenant')
  assert.notEqual(blindIndex('123456789012', { ...s, tenantUuid: '22222222-2222-4222-8222-222222222222' }, key), a)
  assert.notEqual(blindIndex('123456789013', s, key), a)
  assert.notEqual(blindIndex('123456789012', { ...s, field: 'other' }, key), a)
  assert.notEqual(blindIndex('123456789012', s, Buffer.alloc(32, 8)), a)
})

test('a keyring file is parsed strictly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'p115-keys-'))
  try {
    const file = (name: string, text: string) => { const p = join(dir, name); writeFileSync(p, text); return p }
    const b64 = (k: Buffer) => k.toString('base64')
    const good = loadDataKeys(file('good.json', JSON.stringify({ active: 'k2', keys: { k1: b64(K1), k2: b64(K2) } })))
    assert.equal(good.active, 'k2')
    assert.deepEqual(good.keys.get('k1'), K1)
    for (const bad of [
      'not json', '{}', JSON.stringify({ active: 'k1', keys: {} }),
      JSON.stringify({ active: 'k3', keys: { k1: b64(K1) } }),
      JSON.stringify({ active: 'k1', keys: { k1: b64(K1).slice(1) } }),
      JSON.stringify({ active: 'k1', keys: { k1: b64(Buffer.alloc(16)) } }),
      JSON.stringify({ active: 'k0', keys: { k0: b64(K1) } }),
      JSON.stringify({ active: 'K1', keys: { K1: b64(K1) } }),
      `{"active":"k1","keys":{"k1":"${b64(K1)}","k1":"${b64(K2)}"}}`,
    ]) assert.throws(() => loadDataKeys(file('bad.json', bad)), /data keyring/, bad)
    assert.throws(() => loadDataKeys(join(dir, 'missing.json')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
