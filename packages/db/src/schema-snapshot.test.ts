import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { is } from 'drizzle-orm'
import { PgTable, getTableConfig } from 'drizzle-orm/pg-core'
import * as schema from './schema'

/** The newest snapshot is what the next generated migration is computed from: it must say what the schema says (NEW-908). */
test('guardian consents (minors) keep row level security in the schema', () => {
  assert.equal(getTableConfig(schema.guardianConsents).enableRLS, true)
})

test('the newest drizzle snapshot agrees with the schema about row level security', () => {
  const dir = join(import.meta.dirname, '..', 'migrations', 'meta')
  const newest = readdirSync(dir).filter((f) => /^\d{4}_snapshot\.json$/.test(f)).sort().at(-1)!
  const snap = JSON.parse(readFileSync(join(dir, newest), 'utf8')) as { tables: Record<string, { isRLSEnabled?: boolean }> }
  for (const t of (Object.values(schema) as unknown[]).filter((v): v is PgTable => is(v, PgTable))) {
    const { name, schema: ns, enableRLS } = getTableConfig(t)
    const entry = snap.tables[`${ns ?? 'public'}.${name}`]
    assert.ok(entry, `${name} is in the snapshot ${newest}`)
    assert.equal(Boolean(entry.isRLSEnabled), enableRLS, `${name}: schema RLS ${enableRLS}, snapshot ${newest} ${entry.isRLSEnabled}`)
  }
})
