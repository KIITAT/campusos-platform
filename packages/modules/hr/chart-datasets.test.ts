import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { eq, sql } from 'drizzle-orm'
import { authDb, institutions, users } from '@campusos/db'
import { registerChartDatasets } from '@campusos/module-framework/chart-datasets'
import type { Actor } from './api'
import { plugin } from './plugin'

/** The HR chart dataset (P2-27 b1.08): active staff by employment type, counts only. */

const SLUG = 'hr-chart'
let inst = ''
let other = ''
const ids = { acc: '', fac: '', oacc: '' }
const A = (id: string, role: Actor['role'], tenant = inst): Actor => ({ id, email: `${id}@hrc.test`, role, institutionId: tenant })
const NOW = new Date('2026-11-30T20:00:00Z') // 1 Dec 01:30 IST
const load = (actor: Actor, now = NOW) => plugin.chartLoaders!['hr:active-staff']!.load(actor as never, {}, now)
const staff = (tenant: string, code: string, employment: string, joined: string, left: string | null = null) =>
  authDb.execute(sql`insert into hr_staff (institution_id, employee_code, name, designation, employment, joined_on, left_on)
    values (${tenant}::uuid, ${code}, 'Name ' || ${code}, 'Teacher', ${employment}::hr_employment, ${joined}::date, ${left}::date)`)

before(async () => {
  const rows = await authDb.insert(institutions).values([
    { slug: SLUG, name: 'Chart HR', allowedEmailDomains: ['hrc.test'] },
    { slug: `${SLUG}-o`, name: 'Other HR', allowedEmailDomains: ['hrco.test'] },
  ]).returning({ id: institutions.id })
  inst = rows[0]!.id
  other = rows[1]!.id
  const people = await authDb.insert(users).values([
    { email: 'acc@hrc.test', institutionId: inst, role: 'accounts_staff', name: 'Acc' },
    { email: 'fac@hrc.test', institutionId: inst, role: 'faculty', name: 'Fac' },
    { email: 'oacc@hrco.test', institutionId: other, role: 'accounts_staff', name: 'Acc' },
  ]).returning({ id: users.id })
  ;[ids.acc, ids.fac, ids.oacc] = people.map((p) => p.id) as [string, string, string]
  await staff(inst, 'P1', 'permanent', '2020-01-01')
  await staff(inst, 'P2', 'permanent', '2021-01-01')
  await staff(inst, 'P3', 'permanent', '2022-01-01')
  await staff(inst, 'C1', 'contract', '2024-01-01')
  await staff(inst, 'C2', 'contract', '2024-02-01', '2026-12-31') // leaves in the future: still active today
  await staff(inst, 'X1', 'contract', '2020-01-01', '2026-06-01') // gone
  await staff(inst, 'F1', 'visiting', '2027-01-01') // not joined yet
  await staff(other, 'O1', 'probation', '2020-01-01')
})
after(async () => {
  await authDb.delete(institutions).where(eq(institutions.slug, SLUG))
  await authDb.delete(institutions).where(eq(institutions.slug, `${SLUG}-o`))
})

test('the dataset is office-only, shareable, counts only, and registers from a verified manifest', () => {
  const d = registerChartDatasets(plugin, structuredClone(plugin.manifest)).find((x) => x.id === 'hr:active-staff')!
  assert.deepEqual([d.scope, d.shareable, d.rowCap, d.fields.map((f) => f.key)], ['institution', true, 20, ['employment', 'staff']])
})

test('active staff are counted by employment type: former and future joiners are out, ties follow the enum', async () => {
  assert.deepEqual((await load(A(ids.acc, 'accounts_staff'))).rows, [['permanent', 3], ['contract', 2]])
  // The same people a day earlier IST: the contract leaver and the joiner are unchanged, and a past date drops no one new.
  assert.deepEqual((await load(A(ids.acc, 'accounts_staff'), new Date('2026-05-31T05:00:00Z'))).rows, [['permanent', 3], ['contract', 2]])
  assert.deepEqual((await load(A(ids.acc, 'accounts_staff'), new Date('2026-06-01T05:00:00Z'))).rows, [['permanent', 3], ['contract', 1]])
})

test('another tenant, faculty and no row at all stay out', async () => {
  assert.deepEqual((await load(A(ids.oacc, 'accounts_staff', other))).rows, [['probation', 1]])
  await assert.rejects(load(A(ids.fac, 'faculty')), /not permitted/)
  assert.deepEqual(JSON.stringify((await load(A(ids.acc, 'accounts_staff'))).rows).match(/Name|P1|salary/), null)
})
