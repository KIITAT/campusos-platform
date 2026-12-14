import { createHmac } from 'node:crypto'
import { statSync } from 'node:fs'
import { sql } from 'drizzle-orm'
import { legacyAssistantKey, loadAssistantKeys, type AssistantKeys } from './assistant-keys'
import { readOnlyBatch, withTenant } from './client'

/**
 * Database seams for the on-prem assistant (P2-25a1). Exported on the
 * `@campusos/db/assistant` subpath only, so the plugin shim's value exports
 * stay as they were.
 */

/**
 * Runs `run` in one read-only, repeatable-read transaction for one institution.
 * A module's own `withTenant` reached from `run` joins it as a savepoint, so
 * the ordinary handler runs unmodified and cannot write. The default 3 s
 * statement timeout is per tool: the trial balance and budget take 10 s.
 */
export function withAssistantRead<T>(
  institutionId: string,
  run: () => Promise<T>,
  opts: { statementTimeoutMs?: 3000 | 10000 } = {},
): Promise<T> {
  return readOnlyBatch(institutionId, opts.statementTimeoutMs ?? 3000, run)
}

export type AssistantEvent = {
  kind: 'question' | 'tool' | 'answer'
  status: 'received' | 'started' | 'ok' | 'unavailable' | 'denied' | 'limited' | 'busy' | 'cancelled' | 'failed' | 'changed' | 'csv' | 'print'
  tool?: string | null
  source?: string | null
  rowCount?: number | null
  /** What the commitment covers: the question, the validated arguments, the evidence or the output envelope. Never stored. */
  content: unknown
}
export type EventActor = { institutionId: string; id: string }

/**
 * The key version written to new rows when no keyring is mounted (tests, local demo): the historic v1 derived
 * from AUTH_SECRET. A deployed hub mounts CAMPUSOS_ASSISTANT_COMMITMENT_KEYS_FILE (P1-15 b.3), whose active
 * version is written and whose other versions stay available to verify older rows.
 */
export const KEY_VERSION = 1

const KINDS = ['question', 'tool', 'answer']
const STATUSES = ['received', 'started', 'ok', 'unavailable', 'denied', 'limited', 'busy', 'cancelled', 'failed', 'changed', 'csv', 'print']
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** Sorted-key JSON, so the same value always commits to the same bytes. */
export function canonicalBytes(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v) ?? 'null'
}

const keyringCache = new Map<string, { mtimeMs: number; keyring: AssistantKeys }>()
/** The mounted keyring, or null when none is configured. A configured file that cannot be read fails closed. */
function keyring(): AssistantKeys | null {
  const path = process.env.CAMPUSOS_ASSISTANT_COMMITMENT_KEYS_FILE
  if (!path) return null
  const { mtimeMs } = statSync(path)
  const hit = keyringCache.get(path)
  if (hit && hit.mtimeMs === mtimeMs) return hit.keyring
  const loaded = { mtimeMs, keyring: loadAssistantKeys(path) }
  keyringCache.set(path, loaded)
  return loaded.keyring
}

/** The version new rows are written under. */
export function activeKeyVersion(): number {
  return keyring()?.active ?? KEY_VERSION
}

function key(version: number): Buffer {
  const ring = keyring()
  if (ring) {
    const found = ring.keys.get(version)
    if (!found) throw new Error(`assistant commitment key v${version} is missing from the keyring`)
    return found
  }
  const secret = process.env.AUTH_SECRET
  if (!secret) throw new Error('AUTH_SECRET is required to commit an assistant event')
  return legacyAssistantKey(secret, version)
}

/** HMAC-SHA256 over the domain, tenant, actor, turn, ordinal and canonical content, under the key of `version` (R13). */
export function commitment(version: number, actor: EventActor, turnId: string, ordinal: number, content: unknown): string {
  return createHmac('sha256', key(version))
    .update(JSON.stringify(['campusos-assistant-event/1', actor.institutionId, actor.id, turnId, ordinal, canonicalBytes(content)]))
    .digest('hex')
}

/**
 * Appends one event. The live actor row is share-locked first, so an erasure
 * (which updates that row) either finishes before the insert, which then
 * refuses, or waits for it. A retry with the same turn and ordinal succeeds
 * only if its content commits to the stored bytes.
 */
export async function appendEvent(actor: EventActor, turnId: string, ordinal: number, e: AssistantEvent): Promise<void> {
  const valid =
    UUID.test(turnId) && Number.isInteger(ordinal) && ordinal >= 0 && ordinal <= 63 &&
    KINDS.includes(e.kind) && STATUSES.includes(e.status) &&
    (e.tool == null || /^[a-z][a-z0-9_]{0,63}$/.test(e.tool)) &&
    (e.source == null || /^\/[a-z0-9/-]{1,63}$/.test(e.source)) &&
    (e.rowCount == null || (Number.isInteger(e.rowCount) && e.rowCount >= 0 && e.rowCount <= 2000))
  if (!valid) throw new Error('invalid assistant event')
  const version = activeKeyVersion()
  const mac = commitment(version, actor, turnId, ordinal, e.content)
  await withTenant(actor.institutionId, async tx => {
    const live = await tx.execute(sql`select 1 from users where id = ${actor.id} and institution_id = ${actor.institutionId}
      and erased_at is null for share`)
    if (live.rowCount !== 1) throw new Error('assistant actor is not live in this institution')
    const done = await tx.execute(sql`insert into assistant_events
      (institution_id, actor_id, turn_id, ordinal, kind, status, tool, source, row_count, key_version, commitment)
      values (${actor.institutionId}, ${actor.id}, ${turnId}, ${ordinal}, ${e.kind}, ${e.status}, ${e.tool ?? null},
              ${e.source ?? null}, ${e.rowCount ?? null}, ${version}, ${mac})
      on conflict (institution_id, turn_id, ordinal) do nothing`)
    if (done.rowCount === 1) return
    const stored = await tx.execute<{ commitment: string }>(sql`select commitment from assistant_events
      where turn_id = ${turnId} and ordinal = ${ordinal} and actor_id = ${actor.id}`)
    if (stored.rows[0]?.commitment !== mac) throw new Error('assistant event commitment mismatch')
  })
}
