import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import * as ac from '@campusos/module-academic/api'
import { withTenant } from '@campusos/db'
import * as reg from './api'
import { certificates } from './api/roll'
import { certificate, cleanup, closeOwner, college, completions, curriculum, declare, owner, programme, student, type College } from './fixture'

/**
 * Past years, counted after the students have left (NEW-1219, EI-3, EI-8 of the P3-01 review). Every declaration here
 * is ended the way the product ends one, which takes its primary flag away.
 */

const SLUG = 'reg-roll-'
after(async () => {
  await cleanup(SLUG)
  await closeOwner()
})
const table = (ts: reg.ReturnTable[], id: string) => ts.find((t) => t.id === id)!
const row = (ts: reg.ReturnTable[], id: string, first: string) => table(ts, id).rows.find((r) => r[0] === first)!
const sum = (cells: (string | number)[]) => cells.reduce<number>((a, b) => a + Number(b), 0)

const nirfType = (c: College, programId: string, type: string) =>
  owner.query(`insert into regulator_program_facts (program_id, institution_id, nirf_type) values ($1,$2,$3)`, [programId, c.id, type])

/** AISHE's `Total` rows of one measure, added up over the category by gender grid. */
const aishe = async (c: College, id: 'enrolment' | 'examination_results', match: string) => {
  const t = table(await reg.aisheReturn(c.admin, { surveyYear: 2024 }), id)
  return sum(t.rows.filter((r) => r[2] === 'Total' && (id === 'enrolment' || r[1] === match)).flatMap((r) => r.slice(3)))
}

test('graduates and leavers stay in the years they studied (NEW-1219)', async () => {
  const c = await college(SLUG)
  await reg.saveSettings(c.admin, { stateCode: 'KA' })
  const p = await programme(c, 'BSC', 'undergraduate', 6)
  await nirfType(c, p, 'UG3')
  const ids: string[] = []
  for (let k = 0; k < 10; k++) {
    ids.push(await student(c, { programId: p, declaredOn: '2022-07-10', ...(k < 8 ? { endedOn: '2025-06-30', status: 'completed' as const } : {}) }))
  }
  await completions(c, ids, '2025-01-06', '2025-05-20')

  assert.equal(await aishe(c, 'enrolment', ''), 10)
  assert.equal(await aishe(c, 'examination_results', 'Appeared'), 10)
  const nirf = await reg.nirfReturn(c.admin, { rankingYear: 2026 })
  assert.equal(row(nirf, 'student_strength', 'UG3')[3], 10)
  assert.equal(row(nirf, 'placement_UG3', '2022-23')[2], 10)
  const naac = await reg.naacReturn(c.admin, { lastYear: 2024 })
  assert.equal(row(naac, '2.1.1', '2022-23')[2], 10)
  for (const y of ['2022-23', '2023-24', '2024-25']) assert.equal(row(naac, '2.2.1', y)[1], 10, y)
})

test('re-entry, an exit award and a second degree are each counted once (NEW-1219)', async () => {
  const c = await college(SLUG)
  await reg.saveSettings(c.admin, { stateCode: 'KA' })
  const p = await programme(c, 'BSC', 'undergraduate', 6)
  const minor = await programme(c, 'MIN', 'undergraduate', 6)
  const exit = await programme(c, 'DIP', 'diploma', 4)
  const id = await student(c, { programId: p, declaredOn: '2022-07-10', endedOn: '2023-05-30' })
  // An exit award is a completed declaration of no length (decision 2156).
  await owner.query(`insert into academic_student_programs (institution_id, student_id, program_id, declared_on, ended_on, status, is_primary) values ($1,$2,$3,'2023-05-30','2023-05-30','completed',false)`, [c.id, id, exit])
  await declare(c, id, p, '2024-07-01')
  await ac.declareProgram(c.admin as ac.Actor, { studentId: id, programId: minor, declaredOn: '2024-08-01', isPrimary: false })
  const naac = await reg.naacReturn(c.admin, { lastYear: 2025 })
  // Two programmes first joined: BSC in 2022-23 (once, although re-entered) and MIN in 2024-25. The exit award is no admission.
  assert.equal(row(naac, '2.1.1', '2022-23')[2], 1)
  assert.equal(row(naac, '2.1.1', '2023-24')[2], 0)
  assert.equal(row(naac, '2.1.1', '2024-25')[2], 1)
  assert.equal(row(naac, '2.2.1', '2024-25')[1], 1)
  assert.equal(await aishe(c, 'enrolment', ''), 1)
})

test('a student does not appear in a programme on the strength of another programme’s courses', async () => {
  const c = await college(SLUG)
  await reg.saveSettings(c.admin, { stateCode: 'KA' })
  const a = await programme(c, 'AAA', 'undergraduate', 6)
  const b = await programme(c, 'BBB', 'undergraduate', 6)
  const id = await student(c, { programId: a, declaredOn: '2022-07-10', endedOn: '2023-05-30', status: 'transferred_out' })
  await declare(c, id, b, '2023-07-01')
  await completions(c, [id], '2025-01-06', '2025-05-20')
  const t = table(await reg.aisheReturn(c.admin, { surveyYear: 2024 }), 'examination_results')
  assert.equal(sum(t.rows.filter((r) => r[0] === 'AAA' && r[1] === 'Appeared' && r[2] === 'Total').flatMap((r) => r.slice(3))), 0)
})

test('a graduate is dated by finishing, not by the convocation (EI-3)', async () => {
  const c = await college(SLUG)
  await reg.saveSettings(c.admin, { stateCode: 'KA' })
  const p = await programme(c, 'BSC', 'undergraduate', 6)
  await nirfType(c, p, 'UG3')
  const ids: string[] = []
  // The declaration is ended on 30 June, which is already the next academic year.
  for (let k = 0; k < 8; k++) ids.push(await student(c, { programId: p, declaredOn: '2022-07-10', endedOn: '2025-06-30', status: 'completed' }))
  await completions(c, ids, '2025-01-06', '2025-05-20')
  for (const id of ids) await certificate(c, id, p, '2025-11-20')
  await owner.query(`insert into regulator_progressions (institution_id, student_id, academic_year, kind, detail) values ($1,$2,2025,'higher_studies','M.Sc.')`, [c.id, ids[0]])
  // A programme recoded after the certificate was issued keeps its graduates (EI-7).
  await owner.query(`update academic_programs set code = 'BSC2' where id = $1`, [p])

  const naac = await reg.naacReturn(c.admin, { lastYear: 2025 })
  assert.deepEqual(row(naac, '2.6.3', '2024-25').slice(1), [8, 8, '100.00'])
  assert.deepEqual(row(naac, '2.6.3', '2025-26').slice(1, 3), [0, 0])
  assert.equal(row(naac, '5.2.1', '2024-25')[1], 8)
  assert.equal(row(naac, '5.2.2', '2024-25')[2], 1)
  assert.equal(await aishe(c, 'examination_results', 'Passed'), 8)
  const pl = row(await reg.nirfReturn(c.admin, { rankingYear: 2026 }), 'placement_UG3', '2022-23')
  assert.equal(pl[4], 8)
  assert.equal(pl[7], 1)
})

test('exit awards are counted through the parent, by cohort, and join no intake or strength row (EI-8)', async () => {
  const c = await college(SLUG)
  await reg.saveSettings(c.admin, { stateCode: 'KA' })
  const parent = await programme(c, 'BTECH', 'undergraduate', 8)
  const dip = await programme(c, 'DIP', 'diploma', 4)
  await owner.query(`update academic_programs set exit_of_program_id = $1, exit_after_terms = 4 where id = $2`, [parent, dip])
  await nirfType(c, parent, 'UG4')
  const award = async (joined: string, left: string) => {
    const id = await student(c, { programId: parent, declaredOn: joined, endedOn: left })
    await owner.query(`insert into academic_student_programs (institution_id, student_id, program_id, declared_on, ended_on, status, is_primary) values ($1,$2,$3,$4,$4,'completed',false)`, [c.id, id, dip, left])
    await certificate(c, id, dip, left)
  }
  await award('2020-07-10', '2022-05-30')
  // Outside the 2026 template's cohorts (2019 to 2021 for UG4).
  await award('2008-07-10', '2010-05-30')
  let r = await reg.nirfReturn(c.admin, { rankingYear: 2026 })
  assert.equal(row(r, 'exits_UG3_UG4', 'UG4')[2], 1)
  assert.ok(!table(r, 'gaps').rows.some((x) => String(x[0]).includes('DIP')), 'an exit award needs no NIRF type of its own')

  // Given a type of its own, its people still join no intake or strength row.
  await nirfType(c, dip, 'UG4')
  await owner.query(`insert into regulator_intakes (institution_id, program_id, academic_year, sanctioned) values ($1,$2,2024,30)`, [c.id, dip])
  await student(c, { programId: dip, declaredOn: '2024-07-10' })
  r = await reg.nirfReturn(c.admin, { rankingYear: 2026 })
  assert.equal(row(r, 'exits_UG3_UG4', 'UG4')[2], 1)
  assert.equal(row(r, 'student_strength', 'UG4')[3], 0)
  const si = table(r, 'sanctioned_intake')
  assert.equal(si.rows.find((x) => x[0] === 'UG4')![si.columns.indexOf('2024-25')], reg.GAP)
})

test('a doctorate is not dated by its coursework, nor a degree by a later programme’s term (NEW-1601)', async () => {
  const c = await college(SLUG)
  const phd = await programme(c, 'PHD', 'doctoral', 6)
  const bsc = await programme(c, 'BSC', 'undergraduate', 6)
  const msc = await programme(c, 'MSC', 'postgraduate', 4)
  const doctor = await student(c, { programId: phd, declaredOn: '2020-07-10', endedOn: '2025-03-31', status: 'completed' })
  await completions(c, [doctor], '2020-07-10', '2020-12-15')
  await certificate(c, doctor, phd, '2025-05-20')
  // The B.Sc. is left active when the M.Sc. is declared, and the convocation comes after the M.Sc.'s first term began.
  const both = await student(c, { programId: bsc, declaredOn: '2022-07-10' })
  await completions(c, [both], '2025-01-06', '2025-05-20')
  await ac.declareProgram(c.admin as ac.Actor, { studentId: both, programId: msc, declaredOn: '2025-07-01' })
  await completions(c, [both], '2025-07-07', '2025-12-15')
  await certificate(c, both, bsc, '2025-11-20')

  const t = table(await reg.naacReturn(c.admin, { lastYear: 2025 }), '5.2.1')
  assert.deepEqual(t.rows.map((r) => [r[0], r[1]]), [['2021-22', 0], ['2022-23', 0], ['2023-24', 0], ['2024-25', 2], ['2025-26', 0]])
})

test('a graduate who went on to a higher programme here is dated by their own courses (V-1)', async () => {
  const c = await college(SLUG)
  const bsc = await programme(c, 'BSC', 'undergraduate', 6)
  const msc = await programme(c, 'MSC', 'postgraduate', 4)
  const own: string[] = []
  // The B.Sc. left active, ended on the convocation day, and ended after the M.Sc. began.
  for (const endedOn of [undefined, '2026-01-20', '2025-07-31']) {
    const id = await student(c, { programId: bsc, declaredOn: '2022-07-10', ...(endedOn ? { endedOn, status: 'completed' as const } : {}) })
    own.push(await completions(c, [id], '2025-01-06', '2025-05-20'))
    await ac.declareProgram(c.admin as ac.Actor, { studentId: id, programId: msc, declaredOn: '2025-07-01', isPrimary: true })
    await completions(c, [id], '2025-07-07', '2025-12-15')
    await certificate(c, id, bsc, '2026-01-20')
  }
  await curriculum(c, bsc, own)
  const t = table(await reg.naacReturn(c.admin, { lastYear: 2025 }), '5.2.1')
  assert.deepEqual(t.rows.slice(-2).map((r) => [r[0], r[1]]), [['2024-25', 3], ['2025-26', 0]])
})

test('a minor or a diploma taken beside the degree does not cut its terms short (V-1)', async () => {
  const c = await college(SLUG)
  const bsc = await programme(c, 'BSC', 'undergraduate', 6)
  const minor = await programme(c, 'MIN', 'undergraduate', 4)
  const diploma = await programme(c, 'DIP', 'diploma', 2)
  const id = await student(c, { programId: bsc, declaredOn: '2022-07-10' })
  await ac.declareProgram(c.admin as ac.Actor, { studentId: id, programId: minor, declaredOn: '2023-07-01', isPrimary: false })
  await ac.declareProgram(c.admin as ac.Actor, { studentId: id, programId: diploma, declaredOn: '2024-07-01', isPrimary: false })
  const first = await completions(c, [id], '2023-01-09', '2023-05-20')
  await curriculum(c, bsc, [first, await completions(c, [id], '2025-07-07', '2025-11-30')])
  await certificate(c, id, bsc, '2026-01-20')
  const t = table(await reg.naacReturn(c.admin, { lastYear: 2025 }), '5.2.1')
  assert.deepEqual(t.rows.slice(-2).map((r) => [r[0], r[1]]), [['2024-25', 0], ['2025-26', 1]])
})

test('a higher programme is told in academic order, school to doctorate (V-1)', async () => {
  const c = await college(SLUG)
  // `school` was added to the level enum last, so the database sorts it above `doctoral`.
  const steps = [['school', 'diploma'], ['diploma', 'undergraduate'], ['undergraduate', 'postgraduate'], ['postgraduate', 'doctoral']] as const
  for (const [i, [from, to]] of steps.entries()) {
    const lower = await programme(c, `LOW${i}`, from, 6)
    const higher = await programme(c, `HIGH${i}`, to, 4)
    const id = await student(c, { programId: lower, declaredOn: '2022-07-10' })
    await curriculum(c, lower, [await completions(c, [id], '2025-01-06', '2025-05-20')])
    await ac.declareProgram(c.admin as ac.Actor, { studentId: id, programId: higher, declaredOn: '2025-07-01', isPrimary: true })
    await completions(c, [id], '2025-07-07', '2025-12-15')
    await certificate(c, id, lower, '2026-01-20')
  }
  // Read at the certificates: the higher-education returns leave school programmes out.
  const done = await withTenant(c.id, certificates)
  assert.deepEqual(done!.map((x) => x.finishedOn), steps.map(() => '2025-05-20'))
})

/** The probe cases of the fix-round-2 verification (V-9, V-10): a degree is dated by the courses of its own curriculum. */
test('a certificate is dated by the courses of its own curriculum, whatever else was declared (V-9, V-10)', async () => {
  const c = await college(SLUG)
  type Level = Parameters<typeof programme>[2]
  type Term = [startsOn: string, endsOn: string, of: 'own' | 'other']
  const spring: Term = ['2025-01-06', '2025-05-20', 'own']
  const autumn = (of: 'own' | 'other'): Term => ['2025-07-07', '2025-12-15', of]
  const cases: { name: string; level?: Level; other: Level; declared: string; left?: string; terms: Term[]; finished: string }[] = [
    { name: 'M.Sc. declared a day after its term began', other: 'postgraduate', declared: '2025-07-08', terms: [spring, autumn('other')], finished: '2025-05-20' },
    { name: 'M.Sc. declared a month after its term began', other: 'postgraduate', declared: '2025-08-10', terms: [spring, autumn('other')], finished: '2025-05-20' },
    { name: 'M.Tech. declared beside the final year', other: 'postgraduate', declared: '2024-07-01', terms: [['2024-01-08', '2024-05-20', 'own'], ['2024-07-08', '2024-12-15', 'other'], spring], finished: '2025-05-20' },
    { name: 'backlog passed during the M.Sc.', other: 'postgraduate', declared: '2025-07-01', terms: [spring, autumn('other'), autumn('own')], finished: '2025-12-15' },
    { name: 'M.Sc. left after a month, then a backlog', other: 'postgraduate', declared: '2025-07-01', left: '2025-08-01', terms: [spring, autumn('own')], finished: '2025-12-15' },
    { name: 'B.Sc. declared beside a two-year diploma', level: 'diploma', other: 'undergraduate', declared: '2022-07-15', terms: [spring, autumn('other')], finished: '2025-05-20' },
    { name: 'B.Ed. after B.Sc.', other: 'undergraduate', declared: '2025-07-01', terms: [spring, autumn('other')], finished: '2025-05-20' },
    { name: 'PG diploma after B.Sc.', other: 'diploma', declared: '2025-07-01', terms: [spring, autumn('other')], finished: '2025-05-20' },
    { name: 'minor beside the degree, ending later', other: 'undergraduate', declared: '2023-07-01', terms: [spring, autumn('other')], finished: '2025-05-20' },
  ]
  const ids: string[] = []
  for (const [i, x] of cases.entries()) {
    const certified = await programme(c, `OWN${i}`, x.level ?? 'undergraduate', 6)
    const other = await programme(c, `OTH${i}`, x.other, 4)
    const id = await student(c, { programId: certified, declaredOn: '2022-07-10' })
    const second = (await ac.declareProgram(c.admin as ac.Actor, { studentId: id, programId: other, declaredOn: x.declared, isPrimary: false })).id
    if (x.left) await ac.endStudentProgram(c.admin as ac.Actor, { studentProgramId: second, status: 'withdrawn', endedOn: x.left })
    const own: string[] = []
    for (const [from, to, of] of x.terms) {
      const course = await completions(c, [id], from, to)
      if (of === 'own') own.push(course)
    }
    await curriculum(c, certified, own)
    await certificate(c, id, certified, '2026-01-20')
    ids.push(id)
  }
  const done = new Map((await withTenant(c.id, certificates))!.map((x) => [x.studentId, x.finishedOn]))
  assert.deepEqual(cases.map((x, i) => [x.name, done.get(ids[i]!)]), cases.map((x) => [x.name, x.finished]))
})

test('a curriculum of open requirements only falls back to the last passed term (V-10)', async () => {
  const c = await college(SLUG)
  const p = await programme(c, 'OPEN', 'undergraduate', 6)
  const id = await student(c, { programId: p, declaredOn: '2022-07-10' })
  await completions(c, [id], '2025-01-06', '2025-05-20')
  await completions(c, [id], '2025-07-07', '2025-12-15')
  await curriculum(c, p, [])
  await certificate(c, id, p, '2026-01-20')
  assert.deepEqual((await withTenant(c.id, certificates))!.map((x) => x.finishedOn), ['2025-12-15'])
})

test('with one declaration a backlog outside the curriculum still dates the degree (V-13)', async () => {
  const c = await college(SLUG)
  const done: string[] = []
  // The last backlog paper is an open elective, or the equivalent of a course the curriculum names.
  for (const [i, equivalent] of [false, true].entries()) {
    const p = await programme(c, `SOLO${i}`, 'undergraduate', 6)
    const id = await student(c, { programId: p, declaredOn: '2022-07-10' })
    const own = await completions(c, [id], '2025-01-06', '2025-05-20')
    const named = [own]
    const last = await completions(c, [id], '2025-07-07', '2025-12-15')
    if (equivalent) {
      const original = await completions(c, [], '2024-07-08', '2024-12-15')
      named.push(original)
      await owner.query(`insert into academic_course_equivalences (institution_id, course_id, equivalent_course_id) values ($1,$2,$3)`, [c.id, original, last])
    }
    await curriculum(c, p, named)
    await certificate(c, id, p, '2026-01-20')
    done.push(id)
  }
  const by = new Map((await withTenant(c.id, certificates))!.map((x) => [x.studentId, x.finishedOn]))
  assert.deepEqual(done.map((id) => by.get(id)), ['2025-12-15', '2025-12-15'])
})
