import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { eq, sql } from 'drizzle-orm'
import { authDb, institutions, withTenant } from '@campusos/db'
import { attendanceSummaryWithin } from './api'

/**
 * NEW-2652: the attendance summary counted a student's marks again for every
 * class (the classes present, then once per missed lesson). The marks are read
 * once, and the figures stay as they were: excuses of one class or of all,
 * overlapping and revoked ones, the day of a lesson in the institution's zone,
 * the term asked for, a class that has held nothing, and the daily register.
 */

const SLUG = 'att-summary-plan'
let inst = ''
const id = (kind: string, n: number) => `00000000-0000-4000-8000-${kind}${String(n).padStart(12 - kind.length, '0')}`
const STUDENT = 'sumplan-student'
const COURSES = 4

before(async () => {
  await authDb.delete(institutions).where(eq(institutions.slug, SLUG))
  const [i] = await authDb.insert(institutions).values({ slug: SLUG, name: 'Sum School', allowedEmailDomains: [`${SLUG}.test`] }).returning({ id: institutions.id })
  inst = i!.id
  const run = (q: ReturnType<typeof sql>) => authDb.execute(q)
  await run(sql`insert into users (id, email, institution_id, role, name) values
    (${STUDENT}, 's@att-summary-plan.test', ${inst}, 'student', 'S'), ('sumplan-teacher', 't@att-summary-plan.test', ${inst}, 'faculty', 'Teacher'),
    ('sumplan-other', 'o@att-summary-plan.test', ${inst}, 'student', 'O')`)
  await run(sql`insert into academic_departments (id, institution_id, code, name) values (${id('d', 1)}, ${inst}, 'D', 'D')`)
  await run(sql`insert into academic_programs (id, institution_id, department_id, code, name, level, duration_terms) values (${id('a', 1)}, ${inst}, ${id('d', 1)}, 'P', 'P', 'undergraduate', 8)`)
  await run(sql`insert into academic_sections (id, institution_id, program_id, label, admission_year) values (${id('b', 1)}, ${inst}, ${id('a', 1)}, 'A', 2026)`)
  await run(sql`insert into academic_section_members (institution_id, section_id, user_id) values (${inst}, ${id('b', 1)}, ${STUDENT}), (${inst}, ${id('b', 1)}, 'sumplan-other')`)
  await run(sql`insert into academic_terms (id, institution_id, code, name, starts_on, ends_on) values
    (${id('c', 1)}, ${inst}, 'T1', 'T1', '2026-01-01', '2026-05-31'), (${id('c', 2)}, ${inst}, 'T2', 'T2', '2026-07-01', '2026-12-01')`)
  await run(sql`insert into academic_rooms (id, institution_id, code, capacity) values (${id('e', 1)}, ${inst}, 'R', 60)`)
  // Courses 1 to 4 in term 2, course 5 in term 1; course 4 has held nothing.
  for (let n = 1; n <= COURSES + 1; n++) {
    await run(sql`insert into academic_courses (id, institution_id, department_id, code, title, credits) values (${id('f', n)}, ${inst}, ${id('d', 1)}, ${`C${n}`}, ${`Course ${n}`}, 4)`)
    await run(sql`insert into academic_offerings (id, institution_id, term_id, course_id, section_id, faculty_user_id) values (${id('0', n)}, ${inst}, ${id('c', n > COURSES ? 1 : 2)}, ${id('f', n)}, ${id('b', 1)}, 'sumplan-teacher')`)
    await run(sql`insert into academic_slots (id, institution_id, offering_id, room_id, day_of_week, starts_at, ends_at, term_dates) values
      (${id('1', n)}, ${inst}, ${id('0', n)}, ${id('e', 1)}, ${n}, '09:00', '10:00', daterange('2026-01-01', '2026-12-31'))`)
  }
  // Ten lessons each on 1 to 10 August (course 5: 1 to 10 February). The student is at the even ones; the other student at all.
  for (let n = 1; n <= COURSES + 1; n++) {
    if (n === COURSES) continue
    for (let d = 1; d <= 10; d++) {
      const session = id('2', n * 100 + d)
      const at = `2026-${n > COURSES ? '02' : '08'}-${String(d).padStart(2, '0')} 06:00:00+00`
      await run(sql`insert into attendance_sessions (id, institution_id, slot_id, offering_id, opened_by, token_secret, opened_at, closed_at) values
        (${session}, ${inst}, ${id('1', n)}, ${id('0', n)}, 'sumplan-teacher', 'x', ${at}, ${at})`)
      for (const who of d % 2 === 0 ? [STUDENT, 'sumplan-other'] : ['sumplan-other'])
        await run(sql`insert into attendance_records (institution_id, session_id, student_id, method) values (${inst}, ${session}, ${who}, 'scan')`)
    }
  }
  // 20:00 UTC on 10 August is 11 August in the institution's zone (Asia/Kolkata by default).
  await run(sql`insert into attendance_sessions (id, institution_id, slot_id, offering_id, opened_by, token_secret, opened_at, closed_at) values
    (${id('2', 111)}, ${inst}, ${id('1', 1)}, ${id('0', 1)}, 'sumplan-teacher', 'x', '2026-08-10 20:00:00+00', '2026-08-10 20:00:00+00')`)
  const excuse = async (offering: string | null, from: string, to: string, revoked = false, student = STUDENT) => {
    await run(sql`insert into attendance_excuses (institution_id, student_id, offering_id, from_on, to_on, kind, reason) values
      (${inst}, ${student}, ${offering}, ${from}, ${to}, 'medical', 'a certificate')`)
    // Revoked by an update, as the product does: an insert arrives unrevoked.
    if (revoked) await run(sql`update attendance_excuses set revoked_at = now(), revoke_reason = 'entered by mistake' where institution_id = ${inst} and from_on = ${from} and student_id = ${student}`)
  }
  await excuse(null, '2026-08-01', '2026-08-03') // the 1st and 3rd, every class
  await excuse(null, '2026-08-03', '2026-08-04') // overlaps: the 3rd counts once
  await excuse(id('0', 2), '2026-08-05', '2026-08-05') // course 2 only
  await excuse(null, '2026-08-07', '2026-08-07', true) // revoked
  await excuse(null, '2026-08-09', '2026-08-09', false, 'sumplan-other') // somebody else's
  await excuse(null, '2026-08-11', '2026-08-11') // the late lesson's own day
  await excuse(null, '2026-02-01', '2026-02-01') // the earlier term
  for (const [on, present] of [['2026-08-01', false], ['2026-08-02', true], ['2026-08-09', false], ['2026-02-02', true]] as const)
    await run(sql`insert into attendance_daily_marks (institution_id, section_id, on_date, student_id, present) values (${inst}, ${id('b', 1)}, ${on}, ${STUDENT}, ${present})`)
})

after(async () => {
  await authDb.delete(institutions).where(eq(institutions.slug, SLUG))
})

const figures = async (term?: string | null) =>
  (await withTenant(inst, (tx) => attendanceSummaryWithin(tx, inst, STUDENT, term))).lines.map((l) => [l.term, l.courseCode, l.held, l.present, l.excused, l.absent])

test('the figures by class: excuses, the time zone, terms, a class with no lesson, the daily register', async () => {
  const period = [['T2', 'C1', 11, 5, 3, 3], ['T2', 'C2', 10, 5, 3, 2], ['T2', 'C3', 10, 5, 2, 3], ['T2', 'C4', 0, 0, 0, 0], ['T1', 'C5', 10, 5, 1, 4]]
  assert.deepEqual(await figures(), [...period, ['', 'Daily', 4, 2, 1, 1]])
  assert.deepEqual(await figures(id('c', 2)), [...period.slice(0, 4), ['T2', 'Daily', 3, 1, 1, 1]])
  assert.deepEqual(await figures(id('c', 1)), [...period.slice(4), ['T1', 'Daily', 1, 1, 0, 0]])
})

test('the student’s marks are read once, however many classes and missed lessons there are (NEW-2652)', async () => {
  for (const term of [null, id('c', 2)]) {
    let loops = 0
    await withTenant(inst, async (tx) => {
      const spy = {
        select: tx.select.bind(tx),
        execute: async (query: Parameters<typeof tx.execute>[0]) => {
          const { rows } = await tx.execute<{ 'QUERY PLAN': [{ Plan: Node }] }>(sql`explain (analyze, format json) ${query}`)
          const walk = (p: Node) => {
            if (p['Relation Name'] === 'attendance_records') loops += p['Actual Loops']
            p.Plans?.forEach(walk)
          }
          walk(rows[0]!['QUERY PLAN'][0].Plan)
          return tx.execute(query)
        },
      }
      await attendanceSummaryWithin(spy as never, inst, STUDENT, term)
    })
    assert.equal(loops, 1, `scans of attendance_records, term ${term}`)
  }
})

type Node = { 'Relation Name'?: string; 'Actual Loops': number; Plans?: Node[] }
