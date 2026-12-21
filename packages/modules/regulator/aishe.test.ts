import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { sql } from 'drizzle-orm'
import { withTenant } from '@campusos/db'
import { parseCsvRecords } from '@campusos/module-framework'
import * as reg from './api'
import { cleanup, closeOwner, college, owner, programme, student } from './fixture'

/** AISHE DCF-1 2024-25 tables from live data (P3-02c, decisions 2181, 2182). */

const SLUG = 'reg-aishe-'
after(async () => {
  await cleanup(SLUG)
  await closeOwner()
})
const code = (e: unknown) => (e as { code?: string }).code

const col = (t: reg.ReturnTable, name: string) => t.columns.indexOf(name)
const table = (ts: reg.ReturnTable[], id: string) => ts.find((t) => t.id === id)!
const cell = (t: reg.ReturnTable, row: (string | number)[], column: string) => row[col(t, column)]

test('enrolment counts by category and gender add up to the active declarations on the reference date', async () => {
  const c = await college(SLUG)
  const p = await programme(c, 'BSC', 'undergraduate', 6)
  for (const [category, gender] of [['sc', 'M'], ['sc', 'F'], ['obc', 'F'], ['general', 'M'], ['st', 'T']] as const) {
    await student(c, { programId: p, declaredOn: '2024-07-10', category, gender })
  }
  const r = await reg.aisheReturn(c.admin, { surveyYear: 2024 })
  const t = table(r, 'enrolment')
  const total = t.rows.filter((x) => x[2] === 'Total')
  const sum = total.flatMap((x) => x.slice(3) as number[]).reduce((a, b) => a + b, 0)
  assert.equal(sum, 5)
  assert.equal(total.length, 1)
  assert.equal(total[0]![1], '1')
  assert.equal(cell(t, total[0]!, 'SC: Male'), 1)
  assert.equal(cell(t, total[0]!, 'SC: Female'), 1)
  assert.equal(cell(t, total[0]!, 'OBC: Female'), 1)
  assert.equal(cell(t, total[0]!, 'ST: Transgender'), 1)
})

test('a student with no gender fact lands in Unrecorded, not dropped', async () => {
  const c = await college(SLUG)
  const p = await programme(c, 'BSC', 'undergraduate')
  await student(c, { programId: p, declaredOn: '2024-07-10', category: 'sc' })
  await student(c, { programId: p, declaredOn: '2024-07-10' })
  const t = table(await reg.aisheReturn(c.admin, { surveyYear: 2024 }), 'enrolment')
  const row = t.rows.find((x) => x[2] === 'Total')!
  assert.equal(cell(t, row, 'SC: Unrecorded'), 1)
  assert.equal(cell(t, row, 'Unrecorded: Unrecorded'), 1)
})

test('General includes EWS, as the DCF counts it', async () => {
  const c = await college(SLUG)
  const p = await programme(c, 'BSC', 'undergraduate')
  await student(c, { programId: p, declaredOn: '2024-07-10', category: 'general', gender: 'M' })
  await student(c, { programId: p, declaredOn: '2024-07-10', category: 'ews', gender: 'M' })
  const t = table(await reg.aisheReturn(c.admin, { surveyYear: 2024 }), 'enrolment')
  const row = t.rows.find((x) => x[2] === 'Total')!
  assert.equal(cell(t, row, 'General: Male'), 2)
  assert.equal(cell(t, row, 'EWS (out of General): Male'), 1)
})

test('a student declared after the reference date is not counted, and a leaver is not either', async () => {
  const c = await college(SLUG)
  const p = await programme(c, 'BSC', 'undergraduate')
  await student(c, { programId: p, declaredOn: '2024-10-15', category: 'sc', gender: 'M' })
  await student(c, { programId: p, declaredOn: '2023-07-01', endedOn: '2024-08-01', category: 'sc', gender: 'M' })
  const t = table(await reg.aisheReturn(c.admin, { surveyYear: 2024 }), 'enrolment')
  assert.equal(t.rows.length, 0)
  const later = table(await reg.aisheReturn(c.admin, { surveyYear: 2024, asOn: '2024-11-01' }), 'enrolment')
  assert.equal(cell(later, later.rows.find((x) => x[2] === 'Total')!, 'SC: Male'), 1)
})

test('PwBD, minority and foreign rows are counted from the facts', async () => {
  const c = await college(SLUG)
  const p = await programme(c, 'BSC', 'undergraduate')
  await student(c, { programId: p, declaredOn: '2024-07-10', category: 'obc', gender: 'F', pwbd: true, religion: 'muslim' })
  await student(c, { programId: p, declaredOn: '2024-07-10', category: 'obc', gender: 'F', religion: 'sikh', nationality: 'NP' })
  const r = await reg.aisheReturn(c.admin, { surveyYear: 2024 })
  const t = table(r, 'enrolment')
  const kind = (k: string) => cell(t, t.rows.find((x) => x[2] === k)!, 'OBC: Female')
  assert.deepEqual([kind('Total'), kind('PwBD'), kind('Muslim minority'), kind('Other minority')], [2, 1, 1, 1])
  const f = table(r, 'foreign_students')
  assert.equal(f.rows.length, 1)
  assert.equal(f.rows[0]![0], 'NP')
  assert.equal(f.rows[0]![7], 1)
})

test('the programme table shows the intake and names the discipline', async () => {
  const c = await college(SLUG)
  const p = await programme(c, 'BSC', 'undergraduate', 6)
  await withTenant(c.id, async (tx) => {
    await tx.execute(sql`insert into regulator_program_facts (program_id, institution_id, aishe_level, discipline) values (${p}, ${c.id}, 'Under Graduate', 20)`)
    await tx.execute(sql`insert into regulator_intakes (institution_id, program_id, academic_year, sanctioned) values (${c.id}, ${p}, 2024, 120)`)
  })
  const t = table(await reg.aisheReturn(c.admin, { surveyYear: 2024 }), 'programmes')
  assert.deepEqual(t.rows[0]!.slice(0, 8), ['BSC', 'BSC', 'Under Graduate', 20, 'Science', 3, 'regular', 120])
})

test('teaching staff are counted by designation, with no facts row in Unrecorded', async () => {
  const c = await college(SLUG)
  await programme(c, 'BSC', 'undergraduate')
  const [a, b] = ['A', 'B'].map((n) => `${c.tag}-${n}`)
  const ids: string[] = []
  for (const [code, desig] of [[a!, 'Professor'], [b!, 'Professor']] as const) {
    const r = await owner.query(`insert into hr_staff (institution_id, employee_code, name, designation, joined_on) values ($1,$2,$2,$3,'2020-01-01') returning id`, [c.id, code, desig])
    ids.push(r.rows[0]!.id as string)
  }
  await owner.query(`insert into regulator_staff_facts (staff_id, institution_id, gender, social_category, is_teaching) values ($1,$2,'F','sc',true)`, [ids[0], c.id])
  const r = await reg.aisheReturn(c.admin, { surveyYear: 2024 })
  const teaching = table(r, 'teaching_staff')
  const total = teaching.rows.find((x) => x[1] === 'Total')!
  assert.equal(cell(teaching, total, 'SC: Female'), 1)
  // The second member has no facts: not teaching as far as the return can tell, so counted as non-teaching, Unrecorded.
  const non = table(r, 'non_teaching_staff')
  assert.equal(cell(non, non.rows.find((x) => x[1] === 'Total')!, 'Unrecorded: Unrecorded'), 1)
})

test('the AISHE return refuses faculty', async () => {
  const c = await college(SLUG)
  await assert.rejects(reg.aisheReturn(c.faculty, { surveyYear: 2024 }), (e) => code(e) === 'forbidden')
  await assert.rejects(reg.aisheReturn(c.student, { surveyYear: 2024 }), (e) => code(e) === 'forbidden')
})

test('an export writes one return.exported audit and the CSV has its header first', async () => {
  const c = await college(SLUG)
  const p = await programme(c, 'BSC', 'undergraduate')
  await student(c, { programId: p, declaredOn: '2024-07-10', category: 'sc', gender: 'M' })
  const tables = await reg.aisheReturn(c.admin, { surveyYear: 2024 })
  for (const t of tables) {
    const out = await reg.exportTable(c.admin, 'aishe', tables, t.id, 2024)
    const recs = parseCsvRecords(Buffer.from(out.bytes).toString('utf8'))
    assert.deepEqual(recs[0]!.cells, t.columns, t.id)
    assert.equal(recs.length, t.rows.length + 1, t.id)
  }
  const n = await withTenant(c.id, async (tx) => (await tx.execute(sql`select count(*)::int as n from audit_log where action = 'return.exported'`)).rows[0] as { n: number })
  assert.equal(n.n, tables.length)
  await assert.rejects(reg.exportTable(c.admin, 'aishe', tables, 'nope', 2024), (e) => code(e) === 'not_found')
})
