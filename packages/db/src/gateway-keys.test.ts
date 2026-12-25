import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gatewayKeysReady, openGatewayKeys, sealGatewayKeys } from './gateway-keys'

const at = { institutionId: 'i1', connectionId: 'c1', field: 'sealed' as const }
const values = { keyId: 'rzp_test_planted', keySecret: 'planted-secret' }

test('no key file: not ready, and nothing is sealed, in any environment', () => {
  delete process.env.CAMPUSOS_GATEWAY_KEYS_FILE
  assert.equal(gatewayKeysReady(), false)
  assert.throws(() => sealGatewayKeys(values, at), /^Error: gateway keys file is not configured$/)
  assert.throws(() => openGatewayKeys('v1.k1.a.b.c', at), /gateway keys file is not configured/)
  process.env.CAMPUSOS_GATEWAY_KEYS_FILE = join(tmpdir(), 'no-such-gateway-keys')
  assert.equal(gatewayKeysReady(), false)
})

test('a sealed value opens only for its own institution, connection and field', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gateway-keys-'))
  const file = join(dir, 'keys.json')
  process.env.CAMPUSOS_GATEWAY_KEYS_FILE = file
  // A file that is wrong once is not remembered as wrong.
  writeFileSync(file, 'not json')
  assert.equal(gatewayKeysReady(), false)
  writeFileSync(file, JSON.stringify({ active: 'k1', keys: { k1: randomBytes(32).toString('base64') } }))
  assert.equal(gatewayKeysReady(), true)
  const sealed = sealGatewayKeys(values, at)
  assert.ok(!sealed.includes('planted'))
  assert.deepEqual(openGatewayKeys(sealed, at), values)
  for (const other of [{ ...at, institutionId: 'i2' }, { ...at, connectionId: 'c2' }, { ...at, field: 'sealed_pending' as const }]) {
    assert.throws(() => openGatewayKeys(sealed, other), /^Error: field decryption failed$/)
  }
  rmSync(dir, { recursive: true })
})
