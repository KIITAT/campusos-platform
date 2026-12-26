import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { authDb, institutions, users, withTenant } from '@campusos/db'
import * as academic from '@campusos/module-academic/api'
import { markDay, setAttendanceRules, type Actor } from './api'

/** P2-34, step a1: a register saved while offline arrives with an id, possibly more than once. */

const SLUG = 'att-offline'
let inst = ''
const ids = { ct: '', other: '', adm: '', s1: '', s2: '', s3: '', s4: '', s5: '', section: '' }
const A = (id: string, role: Actor['role']): Actor => ({ id, role, institutionId: inst }) as Actor
const ct = () => A(ids.ct, 'faculty')
const admin = () => A(ids.adm, 'institution_admin')
const today = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10)

const stored = async () =>
  Object.fromEntries(
    (
      (await withTenant(inst, (tx) =>
        tx.execute(sql`select student_id, present, status from attendance_daily_marks where section_id = ${ids.section} and on_date = ${today()}::date`),
      )).rows as { student_id: string; present: boolean; status: string | null }[]
    ).map((r) => [r.student_id, [r.present, r.status]]),
  )

before(async () => {
  await authDb.delete(institutions).where(eq(institutions.slug, SLUG))
  const [i] = await authDb.insert(institutions).values({ slug: SLUG, name: 'Offline School', allowedEmailDomains: [`${SLUG}.test`] }).returning({ id: institutions.id })
  inst = i!.id
  const people = await authDb
    .insert(users)
    .values([
      { email: `ct@${SLUG}.test`, institutionId: inst, role: 'faculty', name: 'Class Teacher' },
      { email: `other@${SLUG}.test`, institutionId: inst, role: 'faculty', name: 'Other' },
      { email: `adm@${SLUG}.test`, institutionId: inst, role: 'institution_admin', name: 'Office' },
      { email: `s1@${SLUG}.test`, institutionId: inst, role: 'student', name: 'Asha' },
      { email: `s2@${SLUG}.test`, institutionId: inst, role: 'student', name: 'Bilal' },
      { email: `s3@${SLUG}.test`, institutionId: inst, role: 'student', name: 'Chitra' },
      { email: `s4@${SLUG}.test`, institutionId: inst, role: 'student', name: 'Dev' },
      { email: `s5@${SLUG}.test`, institutionId: inst, role: 'student', name: 'Esha' },
    ])
    .returning({ id: users.id })
  ;[ids.ct, ids.other, ids.adm, ids.s1, ids.s2, ids.s3, ids.s4, ids.s5] = people.map((p) => p.id) as [string, string, string, string, string, string, string, string]
  const setup = admin()
  const dept = await academic.createDepartment(setup, { code: 'sch', name: 'School' })
  const prog = await academic.createProgram(setup, { departmentId: dept.id, code: 'class-7', name: 'Class 7', level: 'school', durationTerms: 2 })
  const term = await academic.createTerm(setup, { code: '2026-t1', name: '2026-27 term 1', startsOn: '2026-04-01', endsOn: '2027-03-31' })
  await academic.setCurrentTerm(setup, { termId: term.id })
  const section = await academic.createSection(setup, { programId: prog.id, label: 'A', admissionYear: 2026 })
  ids.section = section.id
  await academic.setClassTeacher(setup, { sectionId: section.id, email: `ct@${SLUG}.test` })
  for (const s of [ids.s1, ids.s2, ids.s3, ids.s4]) await academic.addSectionMember(setup, { sectionId: section.id, userId: s })
})

beforeEach(async () => {
  await withTenant(inst, async (tx) => {
    await tx.execute(sql`delete from attendance_daily_marks`)
    await tx.execute(sql`delete from notifications`)
    await tx.execute(sql`delete from academic_section_members where user_id = ${ids.s5}`)
  })
  await setAttendanceRules(admin(), { minimumPercent: 75, excusedCounts: true, timeZone: 'Asia/Kolkata' })
})

after(async () => {
  await authDb.delete(institutions).where(eq(institutions.slug, SLUG))
})

const day = () => ({ sectionId: ids.section, onDate: today() })
const grid = (rows: [string, string, string?][]) => ({ ...day(), marks: rows.map(([studentId, status, wasStatus]) => ({ studentId, status, ...(wasStatus === undefined ? {} : { wasStatus }) })) })

const keyed = (actor: Actor, key: string) => ({ ...actor, idempotencyKey: key })
const all = (s1 = 'absent', s2 = 'present') => grid([[ids.s1, s1, ''], [ids.s2, s2, ''], [ids.s3, 'present', ''], [ids.s4, 'present', '']])
const rows = async (q: ReturnType<typeof sql>, tenant = inst) => (await withTenant(tenant, (tx) => tx.execute(q))).rows
const count = async (table: string) => (await rows(sql.raw(`select 1 from ${table}`))).length
const absences = async () => (await rows(sql`select 1 from notifications where user_id = ${ids.s1}`)).length
const stale = (e: unknown) => (e as { code?: string }).code === 'stale_register'
type Saved = Awaited<ReturnType<typeof markDay>> & { submissionId?: string; replayed?: boolean }
const save = (actor: Actor, body: unknown) => markDay(actor, body) as Promise<Saved>

test('the same register sent twice is saved once', async () => {
  const k = randomUUID()
  const audits = async () => (await rows(sql`select 1 from audit_log where action = 'attendance.daily_marked'`)).length
  const before = await audits()
  const first = await save(keyed(ct(), k), all())
  const second = await save(keyed(ct(), k), all())
  assert.ok(first.submissionId)
  assert.equal(second.submissionId, first.submissionId)
  assert.equal(second.replayed, true)
  assert.equal(await audits(), before + 1)
  assert.equal(await absences(), 1)
})

test('two deliveries at once save once', async () => {
  const k = randomUUID()
  const before = await count('attendance_daily_submissions')
  const [a, b] = await Promise.all([save(keyed(ct(), k), all()), save(keyed(ct(), k), all())])
  assert.equal(a.submissionId, b.submissionId)
  assert.equal(await count('attendance_daily_submissions'), before + 1)
})

test('a base that moved is refused whole, and the refused id works after correction', async () => {
  await markDay(admin(), grid([[ids.s2, 'leave', '']]))
  const k = randomUUID()
  await assert.rejects(save(keyed(ct(), k), all()), stale)
  assert.equal((await stored())[ids.s1], undefined)
  assert.equal((await rows(sql`select 1 from attendance_idempotency_keys where key = ${k}`)).length, 0)
  const fixed = grid([[ids.s1, 'absent', ''], [ids.s2, 'present', 'leave']])
  assert.ok((await save(keyed(ct(), k), fixed)).submissionId)
  assert.deepEqual((await stored())[ids.s2], [true, 'present'])
})

test('a state someone already saved is no conflict, and nobody is told twice', async () => {
  await markDay(admin(), grid([[ids.s1, 'absent', '']]))
  await save(keyed(ct(), randomUUID()), all())
  assert.equal(await absences(), 1)
})

test('a pupil the teacher never saw stays unmarked', async () => {
  const body = all()
  await academic.addSectionMember(admin(), { sectionId: ids.section, userId: ids.s5 })
  const r = await save(keyed(ct(), randomUUID()), body)
  assert.equal(r.unmarked, 1)
  assert.equal((await stored())[ids.s5], undefined)
})

test('another person with the same key gets their own answer', async () => {
  const k = randomUUID()
  const mine = await save(keyed(ct(), k), all())
  const theirs = await save(keyed(admin(), k), all())
  assert.ok(theirs.submissionId)
  assert.notEqual(theirs.submissionId, mine.submissionId)
  assert.notEqual(theirs.replayed, true)
})

test('another institution sees no submission', async () => {
  await save(keyed(ct(), randomUUID()), all())
  assert.ok((await count('attendance_daily_submissions')) > 0)
  const [other] = await authDb.insert(institutions).values({ slug: `${SLUG}-b`, name: 'B', allowedEmailDomains: [] }).returning({ id: institutions.id })
  try {
    assert.equal((await rows(sql`select 1 from attendance_daily_submissions`, other!.id)).length, 0)
  } finally {
    await authDb.delete(institutions).where(eq(institutions.id, other!.id))
  }
})

test('a register sent later says what each mark was when it was loaded (NEW-2568)', async () => {
  await markDay(admin(), grid([[ids.s1, 'absent', '']]))
  const capturedAt = new Date().toISOString()
  // The old list, and a grid row with nothing to compare, would overwrite the office's mark.
  for (const late of [
    { ...day(), absent: [], capturedAt },
    { ...grid([[ids.s1, 'present']]), capturedAt },
    { ...grid([[ids.s2, 'present', ''], [ids.s1, 'present']]), capturedAt },
  ]) {
    await assert.rejects(save(keyed(ct(), randomUUID()), late), /reload the register/)
  }
  assert.deepEqual((await stored())[ids.s1], [false, 'absent'])
  // Sent at once, both old shapes are taken as before.
  await save(ct(), grid([[ids.s2, 'present']]))
  await save(ct(), { ...day(), absent: [ids.s1] })
  assert.ok((await save(keyed(ct(), randomUUID()), { ...grid([[ids.s3, 'present', '']]), capturedAt })).submissionId)
})
