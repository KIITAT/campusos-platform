import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { like } from 'drizzle-orm'
import { authDb, institutions, users } from '@campusos/db'
import { authorizeRoute } from '@campusos/module-framework'
import { registerAiTools } from '@campusos/module-framework/ai-tools'
import { budgetReport, closePeriod, listPeriodViews, postEntry, setBudget, trialBalanceReport, type Actor } from './api'
import { aiTools, preflight, projectors } from './ai-tools'
import { plugin } from './plugin'

/** The finance assistant tools (P2-25a1, pair 6): the real GET handlers, projected to the declared fields only. */

let n = 0
const SLUG = 'fin-ai-'
const year = new Date().getUTCFullYear()
/** The April-to-March year that today's entries fall in, on the date the books give them (India). */
const fyDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date())
const fy = Number(fyDay.slice(0, 4)) - (Number(fyDay.slice(5, 7)) < 4 ? 1 : 0)

async function books(label: number) {
  const tag = `${SLUG}${++n}`
  const [i] = await authDb
    .insert(institutions)
    .values({ slug: tag, name: 'AI College', allowedEmailDomains: [`${tag}.test`] })
    .returning({ id: institutions.id })
  const id = i!.id
  const people = await authDb
    .insert(users)
    .values([
      { email: `adm@${tag}.test`, institutionId: id, role: 'institution_admin', name: 'Adm' },
      { email: `acc@${tag}.test`, institutionId: id, role: 'accounts_staff', name: 'Clerk' },
      { email: `fac@${tag}.test`, institutionId: id, role: 'faculty', name: 'Fac' },
    ])
    .returning({ id: users.id })
  const a = (i: number, role: Actor['role'], k: string): Actor => ({ id: people[i]!.id, email: `${k}@${tag}.test`, role, institutionId: id })
  const admin = a(0, 'institution_admin', 'adm')
  // The same labels in every tenant, different values.
  await setBudget(admin, { year: fy, costCenter: 'Computing', accountCode: '5100', amountPaise: label * 1_000_000 })
  await postEntry(admin, {
    memo: 'Salaries', sourceModule: 'manual', sourceRef: `s:${n}`,
    lines: [
      { purpose: 'salaries_expense', debitPaise: label * 100_000, costCenter: 'Computing' },
      { purpose: 'salaries_payable', creditPaise: label * 100_000 },
    ],
  })
  return { id, admin, staff: a(1, 'accounts_staff', 'acc'), faculty: a(2, 'faculty', 'fac') }
}

after(async () => {
  await authDb.delete(institutions).where(like(institutions.slug, `${SLUG}%`))
})

const tool = (id: string) => aiTools.find((t) => t.id === id)!
const project = (id: string, raw: unknown, args: Record<string, string | number> = {}) => projectors[id]!(raw, args)

test('the descriptors validate and register from a verified manifest', () => {
  assert.deepEqual(aiTools.map((t) => t.id), ['finance_budget', 'finance_period', 'finance_balance'])
  assert.deepEqual(registerAiTools(plugin, structuredClone(plugin.manifest)).map((t) => t.id), aiTools.map((t) => t.id))
  assert.deepEqual(registerAiTools(plugin, null), [])
  assert.equal(tool('finance_balance').statementTimeoutMs, 10000)
  assert.equal(tool('finance_budget').statementTimeoutMs, 10000)
  assert.equal(tool('finance_period').statementTimeoutMs, undefined)
})

test('finance_budget projects the budget rows of the asking tenant only', async () => {
  const [one, two] = [await books(1), await books(2)]
  const a = project('finance_budget', await budgetReport(one.staff, { year: fy }), { year: fy, costCenter: 'Computing' })
  const b = project('finance_budget', await budgetReport(two.staff, { year: fy }), { year: fy })
  assert.deepEqual(a.rows, [['Computing', '5100', 1_000_000, 100_000, 900_000, false]])
  assert.deepEqual(b.rows, [['Computing', '5100', 2_000_000, 200_000, 1_800_000, false]])
  assert.equal(a.complete, true)
  assert.deepEqual(tool('finance_budget').columns.map((c) => c.key), ['costCenter', 'accountCode', 'budgetPaise', 'actualPaise', 'remainingPaise', 'hardLimit'])
  // No account names, committed amounts, ids or notes leave the handler.
  assert.doesNotMatch(JSON.stringify(a), /[0-9a-f]{8}-[0-9a-f]{4}|committed|accountName/i)
  assert.deepEqual(project('finance_budget', await budgetReport(one.staff, { year: fy }), { year: fy, costCenter: 'Library' }).rows, [])
})

test('finance_period reports a stored month, and nothing for a month that has no row', async () => {
  const b = await books(1)
  const last = new Date(Date.UTC(year, new Date().getUTCMonth() - 1, 1))
  const y = last.getUTCFullYear()
  const m = last.getUTCMonth() + 1
  await closePeriod(b.admin, { year: y, month: m })
  const raw = await listPeriodViews(b.staff, { year: y })
  assert.deepEqual(project('finance_period', raw, { year: y, month: m }).rows, [[String(y), String(m), true]])
  assert.deepEqual(project('finance_period', raw, { year: y, month: (m % 12) + 1 }).rows, [])
  assert.deepEqual(project('finance_period', raw, { year: y }).rows.length, 1)
  assert.doesNotMatch(JSON.stringify(project('finance_period', raw, { year: y })), /closedBy|reopen|[0-9a-f]{8}-[0-9a-f]{4}/)
})

test('finance_balance takes the source totals and never adds group and leaf rows', async () => {
  const b = await books(3)
  const from = `${year}-01-01`
  const to = `${year}-12-31`
  const raw = await trialBalanceReport(b.staff, { from, to })
  const out = project('finance_balance', raw, { from, to })
  assert.deepEqual(out.rows, [[from, to, 300_000, 300_000, true]])
  const skewed = project('finance_balance', { ...raw, totals: { ...raw.totals, creditPaise: raw.totals.creditPaise + 1 } }, { from, to })
  assert.equal(skewed.rows[0]![4], false)
  assert.throws(() => project('finance_balance', raw, { from: '2024-01-01', to: '2025-12-31' }), /366/)
  // NEW-414: the same bound is checkable before any read.
  assert.throws(() => preflight.finance_balance!({ from: '2024-01-01', to: '2025-12-31' }), /366/)
  assert.throws(() => preflight.finance_balance!({ from: '2025-02-30', to }), /date/)
  assert.doesNotThrow(() => preflight.finance_balance!({ from, to }))
  assert.throws(() => project('finance_balance', raw, { from: '2025-02-30', to }), /date/)
  assert.throws(() => project('finance_balance', {}, { from, to }), /shape/)
})

test('every source is refused to roles outside the declared set', async () => {
  const b = await books(1)
  for (const t of aiTools) {
    assert.ok(t.roles.every((r) => ['institution_admin', 'super_admin', 'accounts_staff'].includes(r)), t.id)
    for (const path of t.paths) {
      const route = plugin.routes.find((r) => r.method === 'GET' && r.path === path)!
      assert.equal(authorizeRoute(plugin.manifest, route, 'faculty'), 'deny')
      assert.equal(authorizeRoute(plugin.manifest, route, 'student'), 'deny')
      for (const r of t.roles) assert.equal(authorizeRoute(plugin.manifest, route, r), 'allow')
    }
  }
  await assert.rejects(() => budgetReport(b.faculty, { year }))
})
