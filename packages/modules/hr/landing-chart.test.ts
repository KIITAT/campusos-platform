import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { eq, sql } from 'drizzle-orm'
import { authDb, institutions, users } from '@campusos/db'
import type { Actor } from './api'
import { readLandingChart } from './landing-chart'
import { pages } from './pages'

/** The Staff landing chart (P2-27a step 7): active staff by employment type. Counts only. */

const SLUG = 'hr-landing'
let inst = ''
let other = ''
const ids = { acc: '', adm: '', fac: '', oacc: '' }
const A = (id: string, role: Actor['role'], tenant = inst): Actor => ({ id, email: `${id}@hrl.test`, role, institutionId: tenant })
const NOW = new Date('2026-11-30T20:00:00Z') // 1 Dec 01:30 IST
const staff = (tenant: string, code: string, employment: string, joined: string, left: string | null = null) =>
  authDb.execute(sql`insert into hr_staff (institution_id, employee_code, name, designation, employment, joined_on, left_on)
    values (${tenant}::uuid, ${code}, 'Name ' || ${code}, 'Teacher', ${employment}::hr_employment, ${joined}::date, ${left}::date)`)

before(async () => {
  const rows = await authDb.insert(institutions).values([
    { slug: SLUG, name: 'Landing HR', allowedEmailDomains: ['hrl.test'] },
    { slug: `${SLUG}-o`, name: 'Other HR', allowedEmailDomains: ['hrlo.test'] },
  ]).returning({ id: institutions.id })
  inst = rows[0]!.id
  other = rows[1]!.id
  const people = await authDb.insert(users).values([
    { email: 'acc@hrl.test', institutionId: inst, role: 'accounts_staff', name: 'Acc' },
    { email: 'adm@hrl.test', institutionId: inst, role: 'institution_admin', name: 'Adm' },
    { email: 'fac@hrl.test', institutionId: inst, role: 'faculty', name: 'Fac' },
    { email: 'oacc@hrlo.test', institutionId: other, role: 'accounts_staff', name: 'Acc' },
  ]).returning({ id: users.id })
  ;[ids.acc, ids.adm, ids.fac, ids.oacc] = people.map((p) => p.id) as [string, string, string, string]
  await staff(inst, 'P1', 'permanent', '2020-01-01')
  await staff(inst, 'P2', 'permanent', '2021-01-01')
  await staff(inst, 'C1', 'contract', '2024-01-01')
  await staff(inst, 'X1', 'contract', '2020-01-01', '2026-06-01') // gone
  await staff(inst, 'F1', 'visiting', '2027-01-01') // not joined yet
  await staff(other, 'O1', 'probation', '2020-01-01')
})
after(async () => {
  await authDb.delete(institutions).where(eq(institutions.slug, SLUG))
  await authDb.delete(institutions).where(eq(institutions.slug, `${SLUG}-o`))
})

test('active staff by employment type: former and future staff excluded, no person fields', async () => {
  const rows = await readLandingChart(A(ids.acc, 'accounts_staff'), NOW)
  assert.deepEqual(rows, [{ employment: 'permanent', staff: 2 }, { employment: 'contract', staff: 1 }])
  assert.deepEqual(await readLandingChart(A(ids.adm, 'institution_admin'), NOW), rows)
})

test('a lecturer and another tenant are refused or see nothing of this one', async () => {
  await assert.rejects(readLandingChart(A(ids.fac, 'faculty'), NOW), /not permitted/)
  assert.deepEqual(await readLandingChart(A(ids.oacc, 'accounts_staff', other), NOW), [{ employment: 'probation', staff: 1 }])
})

test('the page loads the chart only when asked and draws it only with its key', async () => {
  const page = pages.find((p) => p.path === '/')!
  const req = new Request('http://x/')
  assert.deepEqual(await page.loadChartBlocks!(A(ids.acc, 'accounts_staff') as never, req, []), {})
  assert.deepEqual(Object.keys(await page.loadChartBlocks!(A(ids.acc, 'accounts_staff') as never, req, ['staff-by-employment'])), ['p227_staff_by_employment'])
  const data = { figures: {}, payroll: [], staff: [], components: [], balances: [] }
  const chart = (d: Record<string, unknown>) => page.sections({ ...data, ...d }).find((s) => s.kind === 'chart' && s.id === 'staff-by-employment')
  assert.equal(chart({}), undefined)
  assert.deepEqual(chart({ p227_staff_by_employment: [] }), { kind: 'chart', id: 'staff-by-employment', title: 'Active staff by employment type', type: 'bar', rows: 'p227_staff_by_employment',
    x: 'employment', unit: 'number', series: [{ key: 'staff', label: 'Staff' }], empty: 'No data for these filters.' })
})
