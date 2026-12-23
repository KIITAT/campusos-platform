import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import * as reg from './api'
import { cleanup, closeOwner, college, owner, programme, student, type College } from './fixture'

/** UDISE+ 2025-26 student profile from the live rolls (P3-02d, decision 2184, FUNC-09). */

const SLUG = 'reg-udise-'
after(async () => {
  await cleanup(SLUG)
  await closeOwner()
})
const code = (e: unknown) => (e as { code?: string }).code
const table = (ts: reg.ReturnTable[], id: string) => ts.find((t) => t.id === id)!
const value = (t: reg.ReturnTable, row: (string | number)[], column: string) => row[t.columns.indexOf(column)]

async function school(udiseCode: string | null = '07010100101') {
  const c = await college(SLUG)
  const p = await programme(c, 'CL8', 'school', 2)
  if (udiseCode) await reg.saveSettings(c.admin, { udiseCode })
  return { c, p }
}

async function section(c: College, programId: string, label: string, admissionYear = 2025): Promise<string> {
  const r = await owner.query(`insert into academic_sections (institution_id, program_id, label, admission_year) values ($1,$2,$3,$4) returning id`, [c.id, programId, label, admissionYear])
  return r.rows[0]!.id as string
}
const join = (c: College, sectionId: string, userId: string) =>
  owner.query(`insert into academic_section_members (institution_id, section_id, user_id) values ($1,$2,$3)`, [c.id, sectionId, userId])

test('one row per pupil on the session’s rolls, matching live enrolment', async () => {
  const { c, p } = await school()
  const a = await section(c, p, '8 A')
  const old = await section(c, p, '8 B', 2024)
  const on = await student(c, { programId: p, declaredOn: '2025-04-05', name: 'Asha Rao', roll: '1' })
  const left = await student(c, { programId: p, declaredOn: '2025-04-05', endedOn: '2025-08-01' })
  const lastYear = await student(c, { programId: p, declaredOn: '2024-04-05' })
  await join(c, a, on)
  await join(c, a, left)
  await join(c, old, lastYear)
  const t = table(await reg.udiseReturn(c.admin, { academicYear: 2025 }), 'students')
  assert.equal(t.rows.length, 1)
  const row = t.rows[0]!
  assert.equal(value(t, row, 'Academic Year'), '2025-26')
  assert.equal(value(t, row, 'UDISE Code'), '07010100101')
  assert.equal(value(t, row, 'Section'), 'A')
  assert.equal(value(t, row, '4.1.1 Name'), 'ASHA RAO')
  assert.equal(value(t, row, 'Section Roll No'), '1')
  assert.equal(value(t, row, '4.2.2 Admission date'), '05/04/2025')
  assert.equal(value(t, row, 'Grade/Class'), reg.GAP)
})

test('Aadhaar is always blank', async () => {
  const { c, p } = await school()
  const a = await section(c, p, 'A')
  await join(c, a, await student(c, { programId: p, declaredOn: '2025-04-05', gender: 'F' }))
  const t = table(await reg.udiseReturn(c.admin, { academicYear: 2025 }), 'students')
  assert.equal(value(t, t.rows[0]!, '4.1.7 Aadhaar'), '')
})

test('codes follow the DCF', async () => {
  const { c, p } = await school()
  const a = await section(c, p, 'A')
  await join(c, a, await student(c, { programId: p, declaredOn: '2025-04-05', gender: 'F', religion: 'muslim', category: 'obc', pwbd: true }))
  const t = table(await reg.udiseReturn(c.admin, { academicYear: 2025 }), 'students')
  const row = t.rows[0]!
  assert.deepEqual(['4.1.2 Gender', '4.1.13 Social category', '4.1.14 Minority group'].map((k) => value(t, row, k)), [2, 4, 1])
  assert.deepEqual(['4.1.16 EWS', '4.1.17 CWSN', '4.1.18 Indian national', '4.2.6 RTE 12C'].map((k) => value(t, row, k)), [2, 1, 1, 2])
})

test('teachers carry the Section 3 codes, and the gaps are listed', async () => {
  const { c } = await school()
  const id = (await owner.query(`insert into hr_staff (institution_id, employee_code, name, designation, joined_on) values ($1,$2,'T One','PGT','2020-01-01') returning id`, [c.id, `${c.tag}-T`])).rows[0]!.id
  await owner.query(`insert into regulator_staff_facts (staff_id, institution_id, gender, social_category, is_teaching, appointment, highest_qualification) values ($1,$2,'F','sc',true,'regular','post_graduate')`, [id, c.id])
  const r = await reg.udiseReturn(c.admin, { academicYear: 2025 })
  assert.deepEqual(table(r, 'teachers').rows, [['T ONE', 2, 2, 'regular', 5]])
  assert.ok(table(r, 'gaps').rows.length > 0)
})

test('the export refuses without a UDISE code, and refuses faculty', async () => {
  const { c } = await school(null)
  await assert.rejects(reg.udiseReturn(c.admin, { academicYear: 2025 }), (e) => code(e) === 'regulator_settings_missing')
  await assert.rejects(reg.udiseReturn(c.faculty, { academicYear: 2025 }), (e) => code(e) === 'forbidden')
})
