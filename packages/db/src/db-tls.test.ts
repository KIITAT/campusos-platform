import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { dbTlsOptions } from './db-tls'

const dir = mkdtempSync(join(tmpdir(), 'db-tls-'))
after(() => rmSync(dir, { recursive: true, force: true }))
const PEM = '-----BEGIN CERTIFICATE-----\nMIIBsample\n-----END CERTIFICATE-----\n'
const ca = join(dir, 'db_tls_crt')
writeFileSync(ca, PEM)
const URL_OK = 'postgresql://campusos_app:pw@postgres:5432/campusos'

test('deploy verifies against only the supplied DB certificate', () => {
  const opts = dbTlsOptions({ CAMPUSOS_DB_TLS: '1', CAMPUSOS_DB_TLS_CA_FILE: ca }, URL_OK)
  assert.deepEqual(opts, { ca: PEM, rejectUnauthorized: true })
  // A missing, empty or unreadable trust file is an error, never a silent fallback to no TLS.
  assert.throws(() => dbTlsOptions({ CAMPUSOS_DB_TLS: '1', CAMPUSOS_DB_TLS_CA_FILE: join(dir, 'absent') }, URL_OK), /CAMPUSOS_DB_TLS_CA_FILE/)
  const empty = join(dir, 'empty'); writeFileSync(empty, '\n')
  assert.throws(() => dbTlsOptions({ CAMPUSOS_DB_TLS: '1', CAMPUSOS_DB_TLS_CA_FILE: empty }, URL_OK), /CAMPUSOS_DB_TLS_CA_FILE/)
  const notPem = join(dir, 'notpem'); writeFileSync(notPem, 'hello')
  assert.throws(() => dbTlsOptions({ CAMPUSOS_DB_TLS: '1', CAMPUSOS_DB_TLS_CA_FILE: notPem }, URL_OK), /PEM/)
  // Connection-string SSL settings could override the explicit verification, so they are refused.
  for (const q of ['sslmode=disable', 'sslmode=require', 'ssl=true', 'sslcert=/x', 'sslkey=/x', 'sslrootcert=/x', 'sslnegotiation=direct', 'uselibpqcompat=true']) {
    assert.throws(() => dbTlsOptions({ CAMPUSOS_DB_TLS: '1', CAMPUSOS_DB_TLS_CA_FILE: ca }, `${URL_OK}?${q}`), /SSL|ssl/, q)
  }
})

test('local/test pools retain opt-in TLS', () => {
  assert.equal(dbTlsOptions({}, URL_OK), undefined)
  assert.equal(dbTlsOptions({ CAMPUSOS_DB_TLS: '0' }, URL_OK), undefined)
  // Opt-out leaves the URL alone, including any ssl settings a developer put there.
  assert.equal(dbTlsOptions({}, `${URL_OK}?sslmode=disable`), undefined)
  // The default trust path is the mounted secret.
  assert.throws(() => dbTlsOptions({ CAMPUSOS_DB_TLS: '1' }, URL_OK), /db_tls_crt/)
})
