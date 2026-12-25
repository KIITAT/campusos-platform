import assert from 'node:assert/strict'
import { sql } from 'drizzle-orm'
import { authDb, corePool, institutions, users } from '@campusos/db'
import type { Actor } from './api'

/**
 * Shared by the tests of NEW-1960 and NEW-2141/2142: books written in bulk, statistics that know nothing of
 * them, and a count of the journal rows each statement of a run goes through. The clock is not asked.
 */

/** An institution with `n` two-line entries on one day, in one fund, written in bulk by the owner. */
export async function books(tag: string, n: number, o: { day?: string; module?: string; ref?: ReturnType<typeof sql>; cashPurpose?: string | null } = {}) {
  const day = o.day ?? '2025-10-01'
  const [i] = await authDb
    .insert(institutions)
    .values({ slug: tag, name: 'Plan', allowedEmailDomains: [`${tag}.test`] })
    .returning({ id: institutions.id })
  const id = i!.id
  const [u] = await authDb
    .insert(users)
    .values({ email: `adm@${tag}.test`, institutionId: id, role: 'institution_admin', name: 'Adm' })
    .returning({ id: users.id })
  const one = async (q: ReturnType<typeof sql>) => (await authDb.execute<{ id: string }>(q)).rows[0]!.id
  const cash = await one(sql`insert into finance_accounts (institution_id, code, name, type, subtype, purpose) values (${id}, '9001', 'Cash', 'asset', 'cash', ${o.cashPurpose ?? null}) returning id`)
  const income = await one(sql`insert into finance_accounts (institution_id, code, name, type) values (${id}, '9002', 'Fees', 'income') returning id`)
  const fund = await one(sql`insert into finance_funds (institution_id, code, name, kind) values (${id}, 'F', 'Fund', 'restricted') returning id`)
  await authDb.execute(sql`
    with e as (
      insert into finance_journal_entries (institution_id, posting_date, memo, source_module, source_ref)
      select ${id}, ${day}::date, 'Fee ' || g, ${o.module ?? 'fees'}, ${o.ref ?? sql`'ref:' || g`} from generate_series(1, ${n}::int) g returning id
    )
    insert into finance_journal_lines (institution_id, entry_id, account_id, fund_id, debit_paise, credit_paise)
    select ${id}, e.id, v.account, ${fund}::uuid, v.dr, v.cr
      from e, lateral (values (${cash}::uuid, 100, 0), (${income}::uuid, 0, 100)) v(account, dr, cr)`)
  const actor: Actor = { id: u!.id, email: `adm@${tag}.test`, role: 'institution_admin', institutionId: id }
  return { id, actor, cash, income, fund }
}

type Plan = {
  'Relation Name'?: string
  'Index Name'?: string
  'Actual Rows': number
  'Actual Loops': number
  'Rows Removed by Filter'?: number
  'Rows Removed by Join Filter'?: number
  Plans?: Plan[]
}
/** The most journal rows any one step reads, or any join throws away, over all its loops. */
const rowsRead = (p: Plan): number => {
  const journal = /^finance_(journal|lines_|entries_)/.test(p['Relation Name'] ?? p['Index Name'] ?? '')
  const scanned = journal ? p['Actual Rows'] + (p['Rows Removed by Filter'] ?? 0) : 0
  return Math.max((scanned + (p['Rows Removed by Join Filter'] ?? 0)) * p['Actual Loops'], ...(p.Plans ?? []).map(rowsRead))
}

/**
 * The most rows any step of any query `run` sends has to go through, replayed as the app role in the same
 * transaction settings. It also asserts that nothing is written while nested loops are off (NEW-2141).
 */
export async function worst(run: () => Promise<unknown>) {
  const probe = await corePool.connect()
  const proto = Object.getPrototypeOf(probe) as { query: (...a: unknown[]) => unknown }
  probe.release()
  const real = proto.query
  // One list for each connection: a run of the bank matching agent reads on two, each in its own transaction.
  const connections = new Map<unknown, { text: string; values: unknown[] }[]>()
  proto.query = function (this: unknown, ...a: unknown[]) {
    const q = a[0] as string | { text: string }
    const sent = connections.get(this) ?? []
    connections.set(this, sent)
    sent.push({ text: typeof q === 'string' ? q : q.text, values: (Array.isArray(a[1]) ? a[1] : []) as unknown[] })
    return real.apply(this, a)
  }
  try {
    await run()
  } finally {
    proto.query = real
  }
  let max = 0
  for (const sent of connections.values()) {
    let off = false
    for (const { text } of sent) {
      if (/^\s*set local enable_nestloop = off/i.test(text)) off = true
      else if (/^\s*(set local enable_nestloop = on|commit|rollback)/i.test(text)) off = false
      else if (off) assert.doesNotMatch(text, /^\s*(insert|update|delete)/i, 'written with nested loops off')
    }
    const client = await corePool.connect()
    try {
      for (const { text, values } of sent) {
        if (/finance_journal_lines/.test(text) && /^\s*(select|with)\b/i.test(text)) {
          const { rows } = await client.query(`explain (analyze, format json) ${text}`, values)
          max = Math.max(max, rowsRead((rows[0] as { 'QUERY PLAN': { Plan: Plan }[] })['QUERY PLAN'][0]!.Plan))
        } else if (/^\s*(begin|commit|rollback|set |select set_config)/i.test(text)) await client.query(text, values)
      }
    } finally {
      client.release()
    }
  }
  assert.ok(max > 0, 'a statement over journal lines was explained')
  return max
}

/**
 * Forty older institutions, analysed, then `write`: the planner then expects one row of everything `write`
 * adds. Autovacuum would analyse in between and let a bad plan pass, so it is off meanwhile.
 */
export async function staleStats<T>(slug: string, write: () => Promise<T>, check: (w: T) => Promise<void>) {
  const tables = ['finance_journal_entries', 'finance_journal_lines']
  const each = (what: (table: string) => string) => Promise.all(tables.map((t) => authDb.execute(sql.raw(what(t)))))
  await each((t) => `alter table ${t} set (autovacuum_enabled = false)`)
  try {
    for (let i = 0; i < 40; i++) await books(`${slug}old-${i}`, 500)
    for (const t of [...tables, 'institutions', 'finance_accounts', 'finance_funds']) await authDb.execute(sql.raw(`analyze ${t}`))
    await check(await write())
  } finally {
    await each((t) => `alter table ${t} reset (autovacuum_enabled)`)
  }
}
