import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { like, sql } from 'drizzle-orm'
import { authDb, eraseSubject, institutions, users, withTenant } from '@campusos/db'
import * as ac from '@campusos/module-academic/api'

/** The regulator tables on a real database: isolation, constraints and the erasure hook (P3-01c, decisions 2161 to 2164). */

const SLUG = 'reg-base-'
let n = 0
after(async () => {
  await authDb.delete(institutions).where(like(institutions.slug, `${SLUG}%`))
})

async function college() {
  const tag = `${SLUG}${++n}-${Date.now()}`
  const [i] = await authDb.insert(institutions).values({ slug: tag, name: 'Returns College', allowedEmailDomains: [`${tag}.test`] }).returning({ id: institutions.id })
  const id = i!.id
  const people = await authDb
    .insert(users)
    .values([
      { email: `adm@${tag}.test`, institutionId: id, role: 'institution_admin', name: 'Adm' },
      { email: `s1@${tag}.test`, institutionId: id, role: 'student', name: 'One' },
      { email: `s2@${tag}.test`, institutionId: id, role: 'student', name: 'Two' },
    ])
    .returning({ id: users.id })
  const admin = { id: people[0]!.id, role: 'institution_admin', institutionId: id } as ac.Actor
  const dept = await ac.createDepartment(admin, { code: 'CSE', name: 'Computing' })
  const prog = await ac.createProgram(admin, { departmentId: dept.id, code: 'BSC', name: 'BSc', level: 'undergraduate', durationTerms: 6 })
  return { id, admin, s1: people[1]!.id, s2: people[2]!.id, programId: prog.id }
}

const chain = (e: unknown) => {
  let t = ''
  for (let x: unknown = e; x instanceof Error; x = (x as { cause?: unknown }).cause) t += x.message + '\n'
  return t
}

test('every regulator table is tenant-isolated', async () => {
  const a = await college()
  const b = await college()
  const inserts: Record<string, ReturnType<typeof sql>> = {
    regulator_settings: sql`insert into regulator_settings (institution_id) values (${a.id})`,
    regulator_student_facts: sql`insert into regulator_student_facts (student_id, institution_id) values (${a.s1}, ${a.id})`,
    regulator_staff_facts: sql`insert into regulator_staff_facts (staff_id, institution_id) values (${randomUUID()}, ${a.id})`,
    regulator_program_facts: sql`insert into regulator_program_facts (program_id, institution_id) values (${a.programId}, ${a.id})`,
    regulator_intakes: sql`insert into regulator_intakes (institution_id, program_id, academic_year, sanctioned) values (${a.id}, ${a.programId}, 2025, 60)`,
    regulator_posts: sql`insert into regulator_posts (institution_id, academic_year, sanctioned_teaching) values (${a.id}, 2025, 40)`,
    regulator_progressions: sql`insert into regulator_progressions (institution_id, student_id, academic_year, kind, detail) values (${a.id}, ${a.s1}, 2025, 'higher_studies', 'MSc, IIT')`,
    regulator_account_heads: sql`insert into regulator_account_heads (account_id, institution_id, head) values (${randomUUID()}, ${a.id}, 'opex_salaries')`,
  }
  for (const [table, statement] of Object.entries(inserts)) {
    await withTenant(a.id, (tx) => tx.execute(statement))
    const other = await withTenant(b.id, (tx) => tx.execute(sql.raw(`select 1 from ${table}`)))
    assert.equal(other.rows.length, 0, `${table} leaks across tenants`)
    const own = await withTenant(a.id, (tx) => tx.execute(sql.raw(`select 1 from ${table}`)))
    assert.equal(own.rows.length, 1, table)
    // B cannot write a row that names A either.
    await assert.rejects(withTenant(b.id, (tx) => tx.execute(statement)), (e: unknown) => /row-level security/i.test(chain(e)), table)
  }
})

test('a program fact cannot point at another institution\'s programme', async () => {
  const a = await college()
  const b = await college()
  await assert.rejects(
    withTenant(a.id, (tx) => tx.execute(sql`insert into regulator_program_facts (program_id, institution_id) values (${b.programId}, ${a.id})`)),
    (e: unknown) => /foreign key/i.test(chain(e)),
  )
})

test('the statutory column checks hold', async () => {
  const a = await college()
  const bad = (set: string, re: RegExp) =>
    assert.rejects(withTenant(a.id, (tx) => tx.execute(sql.raw(`insert into regulator_student_facts (student_id, institution_id, ${set.split('=')[0]}) values ('${a.s1}', '${a.id}', ${set.split('=')[1]})`))), (e: unknown) => re.test(chain(e)), set)
  await bad('gender=\'Q\'', /check/i)
  await bad('disability_code=22', /check/i)
  await bad('nationality=\'india\'', /check/i)
  await bad('pen=\'12\'', /check/i)
  // A disability code needs the PwBD flag.
  await assert.rejects(
    withTenant(a.id, (tx) => tx.execute(sql`insert into regulator_student_facts (student_id, institution_id, pwbd, disability_code) values (${a.s1}, ${a.id}, false, 5)`)),
    (e: unknown) => /regulator_student_facts_disability/.test(chain(e)),
  )
  // No column anywhere can hold an Aadhaar number.
  const cols = await authDb.execute(sql`select column_name from information_schema.columns where table_name like 'regulator\_%' and column_name ilike '%aadhaar%'`)
  assert.deepEqual(cols.rows.map((r) => (r as { column_name: string }).column_name), ['name_as_aadhaar'])
})

test('an erasure removes a student\'s facts and blanks their progressions', async () => {
  const a = await college()
  await withTenant(a.id, async (tx) => {
    for (const s of [a.s1, a.s2]) {
      await tx.execute(sql`insert into regulator_student_facts (student_id, institution_id, gender, religion) values (${s}, ${a.id}, 'F', 'jain')`)
      await tx.execute(sql`insert into regulator_progressions (institution_id, student_id, academic_year, kind, detail) values (${a.id}, ${s}, 2025, 'higher_studies', ${'MSc at ' + s})`)
    }
  })
  await eraseSubject(a.id, a.s1, { actorId: a.admin.id, reason: 'erasure requested by the data principal' })
  const facts = await withTenant(a.id, (tx) => tx.execute(sql`select student_id from regulator_student_facts`))
  assert.deepEqual(facts.rows.map((r) => (r as { student_id: string }).student_id), [a.s2])
  const prog = await withTenant(a.id, (tx) => tx.execute(sql`select student_id, detail from regulator_progressions order by student_id`))
  const byStudent = Object.fromEntries(prog.rows.map((r) => [(r as { student_id: string }).student_id, (r as { detail: string }).detail]))
  assert.equal(byStudent[a.s1], '[erased]')
  assert.equal(byStudent[a.s2], 'MSc at ' + a.s2)
})
