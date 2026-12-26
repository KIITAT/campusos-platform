import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { sql } from 'drizzle-orm'
import { authDb } from '@campusos/db'

// What the application role may do on each table (NEW-1104, D2323). Every POS migration adds its tables here.
const SIU = ['pos_outlets', 'pos_registers', 'pos_floors', 'pos_tables', 'pos_stations', 'pos_menu_items', 'pos_variants', 'pos_modifier_groups',
  'pos_modifiers', 'pos_combos', 'pos_orders', 'pos_kots', 'pos_series_counters', 'pos_sessions', 'pos_approvals', 'pos_checkouts', 'pos_postings',
  'pos_receipt_emails', 'pos_idempotency_keys', 'pos_offline_leases']
const SIUD = ['pos_table_orders', 'pos_order_lines', 'pos_tenders', 'pos_refunds', 'pos_guests', 'pos_staff']
const SID = ['pos_recipe_lines', 'pos_item_groups', 'pos_combo_components', 'pos_loyalty_ledger']
const SI = ['pos_bill_consumption', 'pos_wastage', 'pos_stock_counts', 'pos_stock_count_lines', 'pos_menu_history', 'pos_kot_lines', 'pos_cash_movements', 'pos_bills', 'pos_bill_lines', 'pos_bill_taxes', 'pos_credit_notes',
  'pos_credit_lines', 'pos_credit_taxes', 'pos_prints', 'pos_offline_lost', 'pos_series_skips']

const groups: [string[], string[]][] = [[SIU, ['SELECT', 'INSERT', 'UPDATE']], [SIUD, ['SELECT', 'INSERT', 'UPDATE', 'DELETE']], [SID, ['SELECT', 'INSERT', 'DELETE']], [SI, ['SELECT', 'INSERT']]]
type Db = Pick<typeof authDb, 'execute'>

async function check(db: Db) {
  const wrong: string[] = []
  for (const [tables, allowed] of groups) {
    for (const t of tables) {
      for (const p of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) {
        const has = ((await db.execute(sql`select has_table_privilege('campusos_app', ${'public.' + t}, ${p}) as h`)).rows[0] as { h: boolean }).h
        if (has !== allowed.includes(p)) wrong.push(`${t} ${p} is ${has}`)
      }
    }
  }
  // The credit caps lock documents, which needs a column grant a table-level REVOKE would drop (NEW-1109).
  for (const t of ['pos_bills', 'pos_bill_lines']) {
    const has = ((await db.execute(sql`select has_column_privilege('campusos_app', ${'public.' + t}, 'id', 'UPDATE') as h`)).rows[0] as { h: boolean }).h
    if (!has) wrong.push(`${t}(id) UPDATE is false`)
  }
  assert.deepEqual(wrong, [])
}

test('the migrated database holds exactly the narrowed privileges', async () => { await check(authDb) })

test('migration 0001 narrows a database where the host granted everything first', async () => {
  const file = new URL('./migrations/0001_outlets_and_grants.sql', import.meta.url)
  const statements = existsSync(file) ? readFileSync(file, 'utf8').split('--> statement-breakpoint') : []
  const rollback = new Error('rollback')
  await assert.rejects(authDb.transaction(async (tx) => {
    // Tables a later migration creates are narrowed there, which this replay does not run.
    const all = groups.flatMap(([tables]) => tables).filter((t) => !/^pos_(recipe_lines|bill_consumption|wastage|stock_count|offline_|series_skips)/.test(t)).map((t) => 'public.' + t).join(', ')
    await tx.execute(sql.raw(`grant select, insert, update, delete on ${all} to campusos_app`))
    for (const s of statements) if (s.trim()) await tx.execute(sql.raw(s))
    await check(tx)
    throw rollback
  }), (e) => e === rollback)
})
