import { readFileSync } from 'node:fs'

/**
 * Verified PostgreSQL transport (P1-15a.3). A deploy sets CAMPUSOS_DB_TLS=1; every Node client then connects
 * with certificate verification against the one hub certificate in CAMPUSOS_DB_TLS_CA_FILE (default
 * /run/secrets/db_tls_crt), a self-signed leaf used as the trust anchor. Without the flag nothing changes, so
 * local, test and demo runs keep their plain connections.
 *
 * Connection-string SSL settings are refused when the flag is on: pg merges them over explicit options, and a
 * `sslmode=disable` in a URL must not be able to switch verification off.
 */
const FORBIDDEN = ['ssl', 'sslmode', 'sslcert', 'sslkey', 'sslrootcert', 'sslnegotiation', 'uselibpqcompat']

export function dbTlsOptions(env: NodeJS.ProcessEnv, url: string): { ca: string; rejectUnauthorized: true } | undefined {
  if (env.CAMPUSOS_DB_TLS !== '1') return undefined
  const file = env.CAMPUSOS_DB_TLS_CA_FILE || '/run/secrets/db_tls_crt'
  let ca: string
  try {
    ca = readFileSync(file, 'utf8')
  } catch {
    throw new Error(`CAMPUSOS_DB_TLS=1 but CAMPUSOS_DB_TLS_CA_FILE (${file}) cannot be read`)
  }
  if (!ca.trim()) throw new Error(`CAMPUSOS_DB_TLS_CA_FILE (${file}) is empty`)
  if (!/-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----/.test(ca)) throw new Error(`CAMPUSOS_DB_TLS_CA_FILE (${file}) is not a PEM certificate`)
  let params: URLSearchParams
  try {
    params = new URL(url).searchParams
  } catch {
    throw new Error('the database URL is not valid')
  }
  for (const key of FORBIDDEN) {
    if (params.has(key)) throw new Error(`the database URL may not set ${key} when CAMPUSOS_DB_TLS=1 (SSL settings come from the pinned certificate)`)
  }
  return { ca, rejectUnauthorized: true }
}
