import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import * as reg from './api'
import { cleanup, closeOwner, college, owner, programme, student, type College } from './fixture'

/** NAAC RAF 2020 quantitative metric tables over five years (P3-02e, decision 2185). */

const SLUG = 'reg-naac-'
after(async () => {
  await cleanup(SLUG)
  await closeOwner()
})
const code = (e: unknown) => (e as { code?: string }).code
const table = (ts: reg.ReturnTable[], id: string) => ts.find((t) => t.id === id)!
const yearRow = (t: reg.ReturnTable, label: string) => t.rows.find((r) => r[0] === label)!

async function teacher(c: College, n: string, appointment: string, qualification: string) {
  const id = (await owner.query(`insert into hr_staff (institution_id, employee_code, name, designation, joined_on) values ($1,$2,$2,'Lecturer','2018-01-01') returning id`, [c.id, `${c.tag}-${n}`])).rows[0]!.id
  await owner.query(`insert into regulator_staff_facts (staff_id, institution_id, is_teaching, appointment, highest_qualification) values ($1,$2,true,$3,$4)`, [id, c.id, appointment, qualification])
}

test('five years end at lastYear, and admitted students are counted against intake', async () => {
  const c = await college(SLUG)
  const p = await programme(c, 'BSC', 'undergraduate')
  await owner.query(`insert into regulator_intakes (institution_id, program_id, academic_year, sanctioned) values ($1,$2,2024,4)`, [c.id, p])
  await student(c, { programId: p, declaredOn: '2024-07-10', category: 'ews' })
  const r = await reg.naacReturn(c.admin, { lastYear: 2025 })
  const t = table(r, '2.1.1')
  assert.deepEqual(t.rows.map((x) => x[0]), ['2021-22', '2022-23', '2023-24', '2024-25', '2025-26'])
  assert.deepEqual(yearRow(t, '2024-25').slice(1), [4, 1, '25.00'])
  // EWS counts in General and in its own column, as for AISHE (NEW-1200).
  assert.deepEqual(yearRow(table(r, '2.1.2'), '2024-25').slice(1, 6), [0, 0, 0, 1, 1])
})

test('2.4.2 counts only full-time teachers with a doctorate', async () => {
  const c = await college(SLUG)
  await teacher(c, 'a', 'regular', 'phd')
  await teacher(c, 'b', 'regular', 'post_graduate')
  await teacher(c, 'g', 'guest', 'phd')
  const r = await reg.naacReturn(c.admin, { lastYear: 2025 })
  assert.deepEqual(yearRow(table(r, '2.4.2'), '2025-26').slice(1), [2, 1, '50.00'])
})

test('2.6.3 pass percentage rounds half up to 2 decimals', () => {
  assert.equal(reg.percent(1, 800), '0.13')
  assert.equal(reg.percent(2, 3), '66.67')
  assert.equal(reg.percent(1, 0), reg.GAP)
})

test('the NAAC return refuses faculty', async () => {
  const c = await college(SLUG)
  await assert.rejects(reg.naacReturn(c.faculty, { lastYear: 2025 }), (e) => code(e) === 'forbidden')
})
