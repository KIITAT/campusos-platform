import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { like, sql } from 'drizzle-orm'
import { authDb, institutions, users } from '@campusos/db'
import { registerChartDatasets } from '@campusos/module-framework/chart-datasets'
import { postEntry, reverseEntry, type Actor } from './api'
import { plugin } from './plugin'

/** The finance chart datasets (P2-27 b1.03): cash movement from the daily balances, period status through the tool. */

const SLUG = 'fin-chart-'
let n = 0
async function books() {
  const tag = `${SLUG}${++n}`
  const [i] = await authDb.insert(institutions).values({ slug: tag, name: 'Chart College', allowedEmailDomains: [`${tag}.test`] }).returning({ id: institutions.id })
  const id = i!.id
  const people = await authDb.insert(users).values([
    { email: `adm@${tag}.test`, institutionId: id, role: 'institution_admin', name: 'Adm' },
    { email: `fac@${tag}.test`, institutionId: id, role: 'faculty', name: 'Fac' },
  ]).returning({ id: users.id })
  const admin: Actor = { id: people[0]!.id, email: `adm@${tag}.test`, role: 'institution_admin', institutionId: id }
  return { id, admin, faculty: { ...admin, id: people[1]!.id, role: 'faculty' as const } satisfies Actor }
}
after(async () => { await authDb.delete(institutions).where(like(institutions.slug, `${SLUG}%`)) })

const load = (actor: Actor, from: string, to: string) =>
  plugin.chartLoaders!['finance:cash-movement']!.load(actor as never, { dateRange: { from, to } }, new Date('2026-11-30T05:00:00Z'))
const post = (b: Awaited<ReturnType<typeof books>>, postingDate: string, lines: { purpose: string; debitPaise?: number; creditPaise?: number }[]) =>
  postEntry(b.admin, { memo: 'chart', sourceModule: 'manual', sourceRef: `c:${++n}`, postingDate, lines } as never)

test('the datasets register from a verified manifest, period status through the tool', () => {
  const ds = registerChartDatasets(plugin, structuredClone(plugin.manifest))
  assert.deepEqual(ds.map((d) => d.id), ['finance:cash-movement', 'finance:period-status'])
  assert.equal(ds[1]!.toolId, 'finance_period')
  assert.equal(ds[0]!.rowCap, 13)
  assert.equal(ds[0]!.shareable, true)
})

test('cash movement nets each day across cash and bank, then splits inflow, outflow and net by month', async () => {
  const b = await books()
  await post(b, '2026-10-05', [{ purpose: 'cash', debitPaise: 10_000 }, { purpose: 'fee_income', creditPaise: 10_000 }])
  // A transfer between cash and bank nets to zero on its day.
  await post(b, '2026-10-05', [{ purpose: 'bank', debitPaise: 3_000 }, { purpose: 'cash', creditPaise: 3_000 }])
  await post(b, '2026-10-20', [{ purpose: 'salaries_expense', debitPaise: 4_000 }, { purpose: 'bank', creditPaise: 4_000 }])
  // Same day in and out: only the day's net counts.
  await post(b, '2026-11-02', [{ purpose: 'cash', debitPaise: 500 }, { purpose: 'fee_income', creditPaise: 500 }])
  await post(b, '2026-11-02', [{ purpose: 'salaries_expense', debitPaise: 200 }, { purpose: 'cash', creditPaise: 200 }])
  const r = await load(b.admin, '2026-09-15', '2026-11-30')
  assert.equal(r.complete, true)
  assert.deepEqual(r.rows, [['2026-09', 0, 0, 0, 0], ['2026-10', 10_000, 4_000, 14_000, 6_000], ['2026-11', 300, 0, 300, 300]])
  assert.deepEqual((await load(b.admin, '2026-10-06', '2026-10-31')).rows, [['2026-10', 0, 4_000, 4_000, -4_000]])
})

test('a later reversal counts on its own day, and another tenant never leaks in', async () => {
  const b = await books()
  const other = await books()
  const e = await post(b, '2026-10-05', [{ purpose: 'cash', debitPaise: 1_000 }, { purpose: 'fee_income', creditPaise: 1_000 }])
  await post(other, '2026-10-05', [{ purpose: 'cash', debitPaise: 9_999 }, { purpose: 'fee_income', creditPaise: 9_999 }])
  // A free-hand reversal is dated today, so it counts on the day it was made.
  await reverseEntry(b.admin, { entryId: (e as { id: string }).id, reason: 'test reversal' })
  const today = String(((await authDb.execute(sql`select (now() at time zone 'Asia/Kolkata')::date::text as d`)).rows[0] as { d: string }).d)
  const rows = (await load(b.admin, '2026-10-01', today)).rows
  assert.deepEqual(rows[0], ['2026-10', 1_000, 0, 1_000, 1_000])
  assert.deepEqual(rows.find((r) => r[0] === today.slice(0, 7)), today.slice(0, 7) === '2026-10' ? ['2026-10', 1_000, 1_000, 2_000, 0] : [today.slice(0, 7), 0, 1_000, 1_000, -1_000])
})

test('roles, ranges and the month cap are enforced', async () => {
  const b = await books()
  await assert.rejects(load(b.faculty, '2026-10-01', '2026-10-31'), /not permitted/)
  await assert.rejects(plugin.chartLoaders!['finance:cash-movement']!.load(b.admin as never, {}, new Date()), /date range/)
  await assert.rejects(load(b.admin, '2025-01-01', '2026-12-31'), /too many months|cap/i)
})
