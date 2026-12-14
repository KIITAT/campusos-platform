import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'

/**
 * Scope-bound authenticated encryption for stored fields (P1-15c.2, decision 1859).
 *
 * AES-256-GCM, a fresh 12-byte nonce for every seal, a 16-byte tag and additional authenticated data that names
 * where the value lives: tenant, table, row, field and key id. A ciphertext copied to another row, field or tenant,
 * or opened under another key id, is refused. Envelope: `v1.<keyId>.<nonce>.<ciphertext>.<tag>`, each part
 * unpadded base64url in its one canonical spelling. The empty payload is allowed.
 *
 * Every failure to open is the same generic error: no plaintext, key or cause reaches a log or a response.
 */
export type FieldScope = { tenantUuid: string; table: string; rowId: string; field: string }
export type DataKeys = { active: string; keys: ReadonlyMap<string, Buffer> }

const KEY_ID = /^k[1-9][0-9]*$/
const CANONICAL_BASE64 = /^[A-Za-z0-9+/]{43}=$/
const BASE64URL = /^[A-Za-z0-9_-]*$/

const refuse = (): never => { throw new Error('field decryption failed') }

/** A keyring file: `{"active":"k1","keys":{"k1":"<base64 of 32 bytes>"}}`. Keep retired keys while data or backups hold them. */
export function loadDataKeys(path: string): DataKeys {
  const raw = readFileSync(path, 'utf8')
  let parsed: { active?: unknown; keys?: unknown }
  try { parsed = JSON.parse(raw) as typeof parsed } catch { throw new Error('data keyring is not valid JSON') }
  const entries = parsed.keys && typeof parsed.keys === 'object' && !Array.isArray(parsed.keys) ? Object.entries(parsed.keys) : []
  if (entries.length === 0) throw new Error('data keyring has no keys')
  // JSON.parse silently keeps the last of two equal names: count the names in the text.
  const body = /"keys"\s*:\s*\{([^}]*)\}/.exec(raw)?.[1] ?? ''
  if ((body.match(/"[^"]*"\s*:/g) ?? []).length !== entries.length) throw new Error('data keyring repeats a key id')
  const keys = new Map<string, Buffer>()
  for (const [id, value] of entries) {
    if (!KEY_ID.test(id)) throw new Error('data keyring key ids look like k1, k2')
    if (typeof value !== 'string' || !CANONICAL_BASE64.test(value)) throw new Error('data keyring keys are 32-byte base64 values')
    const key = Buffer.from(value, 'base64')
    if (key.length !== 32) throw new Error('data keyring keys are 32-byte base64 values')
    keys.set(id, key)
  }
  if (typeof parsed.active !== 'string' || !keys.has(parsed.active)) throw new Error('data keyring active key is missing')
  return { active: parsed.active, keys }
}

const aad = (scope: FieldScope, keyId: string) =>
  Buffer.from(JSON.stringify([1, scope.tenantUuid, scope.table, scope.rowId, scope.field, keyId]), 'utf8')

/** Encrypt `value` for exactly this tenant, table, row and field under the active key. */
export function seal(value: string, scope: FieldScope, keyring: DataKeys): string {
  const key = keyring.keys.get(keyring.active)
  if (!key) return refuse()
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 })
  cipher.setAAD(aad(scope, keyring.active))
  const body = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
  return ['v1', keyring.active, nonce.toString('base64url'), body.toString('base64url'), cipher.getAuthTag().toString('base64url')].join('.')
}

const canonical = (part: string): Buffer | null => {
  if (!BASE64URL.test(part)) return null
  const bytes = Buffer.from(part, 'base64url')
  return bytes.toString('base64url') === part ? bytes : null
}

/** Decrypt an envelope sealed for this exact scope; any other input, however slightly off, is refused. */
export function open(cipher: string, scope: FieldScope, keyring: DataKeys): string {
  const parts = cipher.split('.')
  if (parts.length !== 5 || parts[0] !== 'v1') return refuse()
  const [, keyId, nonceText, bodyText, tagText] = parts as [string, string, string, string, string]
  const key = KEY_ID.test(keyId) ? keyring.keys.get(keyId) : undefined
  const nonce = canonical(nonceText)
  const body = canonical(bodyText)
  const tag = canonical(tagText)
  if (!key || !nonce || nonce.length !== 12 || !body || !tag || tag.length !== 16) return refuse()
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 })
    decipher.setAAD(aad(scope, keyId))
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8')
  } catch {
    return refuse()
  }
}

/**
 * A deterministic, keyed digest for equality lookups: HMAC-SHA256 over the tenant, table, field and value,
 * lower hex. Equal values match only within one tenant, table and field, and only under one equality key.
 */
export function blindIndex(value: string, scope: Omit<FieldScope, 'rowId'>, equalityKey: Buffer): string {
  return createHmac('sha256', equalityKey)
    .update(JSON.stringify([1, scope.tenantUuid, scope.table, scope.field, value]), 'utf8')
    .digest('hex')
}
