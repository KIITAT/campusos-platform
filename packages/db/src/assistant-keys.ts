import { hkdfSync } from 'node:crypto'
import { readFileSync } from 'node:fs'

/**
 * Versioned assistant commitment keys (P1-15 b.3). A deployed hub mounts a keyring file
 * (`CAMPUSOS_ASSISTANT_COMMITMENT_KEYS_FILE`): `{"active":2,"keys":{"1":"<base64>","2":"<base64>"}}`.
 * Version 1 is the historic key derived from AUTH_SECRET, escrowed once so that rotating AUTH_SECRET
 * leaves every stored commitment verifiable.
 */
export type AssistantKeys = { active: number; keys: ReadonlyMap<number, Buffer> }

/** The historic key of `version`: HKDF over AUTH_SECRET. Exactly what assistant.ts derived before keyrings. */
export function legacyAssistantKey(authSecret: string, version = 1): Buffer {
  return Buffer.from(hkdfSync('sha256', authSecret, 'campusos', `campusos-assistant-event/v${version}`, 32))
}

const CANONICAL_BASE64 = /^[A-Za-z0-9+/]{43}=$/

export function loadAssistantKeys(path: string): AssistantKeys {
  const raw = readFileSync(path, 'utf8')
  let parsed: { active?: unknown; keys?: unknown }
  try { parsed = JSON.parse(raw) as typeof parsed } catch { throw new Error('assistant keyring is not valid JSON') }
  const entries = parsed.keys && typeof parsed.keys === 'object' && !Array.isArray(parsed.keys) ? Object.entries(parsed.keys) : []
  if (entries.length === 0) throw new Error('assistant keyring has no keys')
  // JSON.parse silently keeps the last of two equal names: count the names in the text.
  const body = /"keys"\s*:\s*\{([^}]*)\}/.exec(raw)?.[1] ?? ''
  if ((body.match(/"[^"]*"\s*:/g) ?? []).length !== entries.length) throw new Error('assistant keyring repeats a version')
  const keys = new Map<number, Buffer>()
  for (const [name, value] of entries) {
    if (!/^[1-9][0-9]{0,4}$/.test(name)) throw new Error('assistant keyring versions are positive integers')
    if (typeof value !== 'string' || !CANONICAL_BASE64.test(value)) throw new Error('assistant keys are 32-byte base64 values')
    const key = Buffer.from(value, 'base64')
    if (key.length !== 32) throw new Error('assistant keys are 32-byte base64 values')
    keys.set(Number(name), key)
  }
  if (typeof parsed.active !== 'number' || !keys.has(parsed.active)) throw new Error('assistant keyring active version is missing')
  return { active: parsed.active, keys }
}
