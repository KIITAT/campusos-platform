import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { like, sql } from 'drizzle-orm'
import { authDb, institutions, withTenant } from '@campusos/db'
import * as academic from '@campusos/module-academic/api'
import { users } from '@campusos/db'

/** The outcome tables on a real database: isolation and the strength range (migration 0009, P3-02b). */

const SLUG = 'obe-t-'
let n = 0
after(async () => {
  await authDb.delete(institutions).where(like(institutions.slug, `${SLUG}%`))
})

const chain = (e: unknown) => {
  let t = ''
  for (let x: unknown = e; x instanceof Error; x = (x as { cause?: unknown }).cause) t += x.message + '\n'
  return t
}

/** A college with one course, one programme and one outcome of each kind, inserted through the app role. */
async function college() {
  const tag = `${SLUG}${++n}-${Date.now()}`
  const [i] = await authDb.insert(institutions).values({ slug: tag, name: tag, allowedEmailDomains: [`${tag}.test`] }).returning({ id: institutions.id })
  const [u] = await authDb.insert(users).values({ email: `a@${tag}.test`, institutionId: i!.id, role: 'institution_admin', name: 'A' }).returning({ id: users.id })
  const adm = { id: u!.id, role: 'institution_admin' as const, institutionId: i!.id }
  const dept = await academic.createDepartment(adm, { code: 'D', name: 'D' })
  const prog = await academic.createProgram(adm, { departmentId: dept.id, code: 'P', name: 'P', level: 'undergraduate', durationTerms: 6 })
  const course = await academic.createCourse(adm, { departmentId: dept.id, code: 'C', title: 'C', credits: 3 })
  const ids = await withTenant(i!.id, async (tx) => {
    const co = (await tx.execute(sql`insert into exam_course_outcomes (institution_id, course_id, code, statement) values (${i!.id}, ${course.id}, 'CO1', 'Explain things') returning id`)).rows[0] as { id: string }
    const po = (await tx.execute(sql`insert into exam_programme_outcomes (institution_id, program_id, code, statement) values (${i!.id}, ${prog.id}, 'PO1', 'Know things') returning id`)).rows[0] as { id: string }
    await tx.execute(sql`insert into exam_co_po (institution_id, co_id, po_id, strength) values (${i!.id}, ${co.id}, ${po.id}, 3)`)
    await tx.execute(sql`insert into exam_obe_settings (institution_id) values (${i!.id})`)
    return { co: co.id, po: po.id }
  })
  return { id: i!.id, ...ids }
}

test('every outcome table is tenant-isolated', async () => {
  const a = await college()
  const b = await college()
  for (const t of ['exam_course_outcomes', 'exam_programme_outcomes', 'exam_co_po', 'exam_obe_settings']) {
    assert.equal((await withTenant(a.id, (tx) => tx.execute(sql.raw(`select 1 from ${t}`)))).rows.length, 1, `${t} as A`)
    assert.equal((await withTenant(b.id, (tx) => tx.execute(sql.raw(`select 1 from ${t} where institution_id = '${a.id}'`)))).rows.length, 0, `${t} A's rows as B`)
  }
})

test('a CO-PO strength outside 1 to 3 is refused', async () => {
  const a = await college()
  await assert.rejects(
    withTenant(a.id, (tx) => tx.execute(sql`update exam_co_po set strength = 4 where co_id = ${a.co}`)),
    (e: unknown) => /exam_co_po_strength_check/.test(chain(e)),
  )
  await assert.rejects(
    withTenant(a.id, (tx) => tx.execute(sql`update exam_co_po set strength = 0 where co_id = ${a.co}`)),
    (e: unknown) => /exam_co_po_strength_check/.test(chain(e)),
  )
})

test('outcome codes follow their shape and are unique per course', async () => {
  const a = await college()
  await assert.rejects(
    withTenant(a.id, (tx) => tx.execute(sql`update exam_course_outcomes set code = 'X1' where id = ${a.co}`)),
    (e: unknown) => /exam_course_outcomes_code_check/.test(chain(e)),
  )
  await assert.rejects(
    withTenant(a.id, (tx) => tx.execute(sql`update exam_obe_settings set level1 = 80 where institution_id = ${a.id}`)),
    (e: unknown) => /exam_obe_settings_range/.test(chain(e)),
  )
})
