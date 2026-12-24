import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { withTenant } from '@campusos/db'
import * as reg from './api'
import { cohortYearsOf } from './api/cohort'
import { cleanup, closeOwner, college, curriculum, owner, programme, type College } from './fixture'

/** The returns at 30,000 students on record (NEW-1607): an id list must be looked up, never compared one by one. */

const SLUG = 'reg-scale-'
let seeded = ''
after(async () => {
  // With the foreign keys' own checks, deleting 30,000 users takes minutes: they go first, without triggers.
  if (seeded) {
    const tables = ['ceremony_certificates', 'ceremony_candidates', 'ceremony_events', 'academic_course_completions', 'academic_student_programs', 'academic_student_profiles']
    await owner.query(`set session_replication_role = replica; ${tables.map((t) => `delete from ${t} where institution_id = '${seeded}';`).join(' ')}
      delete from users where institution_id = '${seeded}' and email like 'x%'; set session_replication_role = origin`)
  }
  await cleanup(SLUG)
  await closeOwner()
})

async function seed(c: College): Promise<string[]> {
  const p = await programme(c, 'BSC', 'undergraduate', 6)
  await owner.query(`insert into regulator_program_facts (program_id, institution_id, nirf_type) values ($1,$2,'UG3')`, [p, c.id])
  await owner.query(
    `insert into users (id, email, institution_id, role, name)
     select gen_random_uuid()::text, 'x' || k || '@' || $2 || '.test', $1::uuid, 'student', 'Student ' || k from generate_series(1, 30000) k`,
    [c.id, c.tag],
  )
  const mine = `from users where institution_id = $1 and email like 'x%'`
  await owner.query(`insert into academic_student_profiles (student_id, institution_id, category) select id, institution_id, 'obc' ${mine}`, [c.id])
  await owner.query(
    `insert into academic_student_programs (institution_id, student_id, program_id, declared_on)
     select institution_id, id, $2, make_date(2022 + (row_number() over ())::int % 3, 7, 10) ${mine}`,
    [c.id, p],
  )
  const term = (await owner.query(`insert into academic_terms (institution_id, code, name, starts_on, ends_on) values ($1,'S1','S1','2024-07-01','2024-12-15') returning id`, [c.id])).rows[0]!.id
  const course = (await owner.query(`insert into academic_courses (institution_id, department_id, code, title, credits) values ($1,$2,'S1','S1',4) returning id`, [c.id, c.deptId])).rows[0]!.id
  await owner.query(`insert into academic_course_completions (institution_id, student_id, course_id, term_id, credits, passed, source) select institution_id, id, $2, $3, 4, true, 'internal' ${mine}`, [c.id, course, term])
  // Everyone's degree certificate, on a curriculum that names the course (V-8).
  await curriculum(c, p, [course as string])
  const ceremony = (await owner.query(`insert into ceremony_events (institution_id, name, held_on, status) values ($1,'C','2025-01-20','open') returning id`, [c.id])).rows[0]!.id
  await owner.query(
    `insert into ceremony_candidates (institution_id, ceremony_id, student_id, student_program_id, program_code, program_name, credits_earned, eligible, audited_at)
     select institution_id, $2, student_id, id, 'BSC', 'BSC', 4, true, now() from academic_student_programs where institution_id = $1`,
    [c.id, ceremony],
  )
  await owner.query(
    `insert into ceremony_certificates (institution_id, candidate_id, ceremony_id, student_id, serial, verification_code, student_name, program_code, program_name, credits_earned, conferred_on, audit, docstatus)
     select institution_id, id, ceremony_id, student_id, $2 || student_id, $2 || student_id, 'Name', 'BSC', 'BSC', 4, '2025-01-20', '{"complete":true}', 'submitted' from ceremony_candidates where institution_id = $1`,
    [c.id, c.tag],
  )
  for (const t of ['ceremony_certificates', 'ceremony_candidates', 'users', 'academic_student_profiles', 'academic_student_programs', 'academic_course_completions']) await owner.query(`analyze ${t}`)
  return (await owner.query(`select id ${mine}`, [c.id])).rows.map((r) => r.id as string)
}

const timed = async (label: string, run: () => Promise<unknown>) => {
  const t = performance.now()
  await run()
  const ms = Math.round(performance.now() - t)
  console.log(`${label}: ${ms} ms`)
  return ms
}

test('the returns stay quick with 30,000 students and certificates on record (NEW-1607, V-8)', async () => {
  const c = await college(SLUG)
  await reg.saveSettings(c.admin, { stateCode: 'KA' })
  seeded = c.id
  const ids = await seed(c)
  // One lookup of them all. Compared one by one this takes seconds here, and grows with the square of the number.
  const lookup = await timed('cohortYearsOf', () => withTenant(c.id, (tx) => cohortYearsOf(tx, ids)))
  // Generous bounds for a busy machine.
  assert.ok(lookup < 2500, `cohortYearsOf took ${lookup} ms`)
  for (const [name, run, limit] of [
    ['aishe', () => reg.aisheReturn(c.admin, { surveyYear: 2024 }), 10_000],
    ['nirf', () => reg.nirfReturn(c.admin, { rankingYear: 2026 }), 10_000],
    ['naac', () => reg.naacReturn(c.admin, { lastYear: 2024 }), 15_000],
  ] as const) {
    const ms = await timed(name, run)
    assert.ok(ms < limit, `${name} took ${ms} ms`)
  }
})
