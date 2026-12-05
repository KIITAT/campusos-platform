import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { eq, sql } from 'drizzle-orm'
import { authDb, institutions, users, withTenant } from '@campusos/db'
import * as academic from '@campusos/module-academic/api'
import { registerChartDatasets } from '@campusos/module-framework/chart-datasets'
import type { Actor } from './api'
import { plugin } from './plugin'

/** The attendance chart dataset (P2-27 b1.05): sessions opened per IST day, no student rows. */

const SLUG = 'att-chart'
let inst = ''
const ids = { fac: '', fac2: '', adm: '', hod: '', stu: '', offering: '', room: '' }
const A = (id: string, role: Actor['role']): Actor => ({ id, role, institutionId: inst })
const load = (actor: Actor, from: string, to: string) =>
  plugin.chartLoaders!['attendance:sessions-by-day']!.load(actor as never, { dateRange: { from, to } }, new Date('2026-11-30T05:00:00Z'))

/** One closed session at an instant (a closed one per slot, so the one-open index never gets in the way). */
async function session(openedBy: string, at: string) {
  const slot = await academic.createSlot(A(ids.adm, 'institution_admin'), { offeringId: ids.offering, roomId: ids.room, dayOfWeek: 1, startsAt: '09:00', endsAt: '10:00' }).catch(() => null)
  void slot
  const [s] = (await authDb.execute(sql`select id from academic_slots where offering_id = ${ids.offering}::uuid limit 1`)).rows as { id: string }[]
  await authDb.execute(sql`insert into attendance_sessions (institution_id, slot_id, offering_id, opened_by, token_secret, opened_at, closed_at)
    values (${inst}::uuid, ${s!.id}::uuid, ${ids.offering}::uuid, ${openedBy}, 'x', ${at}::timestamptz, ${at}::timestamptz)`)
}

before(async () => {
  const [i] = await authDb.insert(institutions).values({ slug: SLUG, name: 'Chart Att', allowedEmailDomains: ['attc.test'] }).returning({ id: institutions.id })
  inst = i!.id
  const people = await authDb.insert(users).values([
    { email: 'f@attc.test', institutionId: inst, role: 'faculty', name: 'Fac' },
    { email: 'f2@attc.test', institutionId: inst, role: 'faculty', name: 'Fac2' },
    { email: 'adm@attc.test', institutionId: inst, role: 'institution_admin', name: 'Adm' },
    { email: 'h@attc.test', institutionId: inst, role: 'hod', name: 'Hod' },
    { email: 's@attc.test', institutionId: inst, role: 'student', name: 'Stu' },
  ]).returning({ id: users.id })
  ;[ids.fac, ids.fac2, ids.adm, ids.hod, ids.stu] = people.map((p) => p.id) as [string, string, string, string, string]
  const setup = A(ids.adm, 'institution_admin')
  const dept = await academic.createDepartment(setup, { code: 'cse', name: 'CSE' })
  const prog = await academic.createProgram(setup, { departmentId: dept.id, code: 'btech', name: 'BTech', level: 'undergraduate', durationTerms: 8 })
  const course = await academic.createCourse(setup, { departmentId: dept.id, code: 'cs301', title: 'OS', credits: 4 })
  ids.room = (await academic.createRoom(setup, { code: 'lt-1' })).id
  const term = await academic.createTerm(setup, { code: 't1', name: 'T1', startsOn: '2026-07-01', endsOn: '2026-12-31' })
  const section = await academic.createSection(setup, { programId: prog.id, label: 'a', admissionYear: 2026 })
  ids.offering = (await academic.createOffering(setup, { termId: term.id, courseId: course.id, sectionId: section.id, facultyUserId: ids.fac })).id
  // Sessions: two near the IST midnight boundary, one by another teacher, one outside the window.
  await session(ids.fac, '2026-11-10T18:29:59Z')
  await session(ids.fac, '2026-11-10T18:30:00Z')
  await session(ids.fac, '2026-11-11T05:00:00Z')
  await session(ids.fac2, '2026-11-12T05:00:00Z')
  await session(ids.fac, '2026-10-01T05:00:00Z')
})
after(async () => { await authDb.delete(institutions).where(eq(institutions.slug, SLUG)) })

test('the dataset is private to the teaching roles and registers from a verified manifest', () => {
  const [d] = registerChartDatasets(plugin, structuredClone(plugin.manifest)).filter((x) => x.id === 'attendance:sessions-by-day')
  assert.deepEqual([d!.scope, d!.shareable, d!.maxRangeDays, d!.rowCap], ['assigned', false, 366, 366])
  assert.deepEqual([...d!.roles].sort(), ['faculty', 'hod', 'institution_admin', 'super_admin'])
})

test('sessions count on their IST day: 18:29 and 18:30 UTC fall on different days; zero days are filled', async () => {
  const rows = (await load(A(ids.adm, 'institution_admin'), '2026-11-10', '2026-11-13')).rows
  assert.deepEqual(rows, [
    ['2026-11-10', 'Tuesday', '2026-11-09', 1],
    ['2026-11-11', 'Wednesday', '2026-11-09', 2],
    ['2026-11-12', 'Thursday', '2026-11-09', 1],
    ['2026-11-13', 'Friday', '2026-11-09', 0],
  ])
})

test('a teacher sees only the sessions they opened, an administrator all, a student and an outside reader nothing', async () => {
  const mine = (await load(A(ids.fac, 'faculty'), '2026-11-10', '2026-11-13')).rows.map((r) => r[3])
  assert.deepEqual(mine, [1, 2, 0, 0])
  const other = (await load(A(ids.fac2, 'faculty'), '2026-11-10', '2026-11-13')).rows.map((r) => r[3])
  assert.deepEqual(other, [0, 0, 1, 0])
  await assert.rejects(load(A(ids.stu, 'student'), '2026-11-10', '2026-11-13'), /not permitted/)
  const entry = plugin.chartLoaders!['attendance:sessions-by-day']!
  assert.equal(await entry.canLoad!(A(ids.stu, 'student') as never), false)
  assert.equal(await entry.canLoad!(A(ids.hod, 'hod') as never), true)
})

test('the range is required and capped', async () => {
  const entry = plugin.chartLoaders!['attendance:sessions-by-day']!
  await assert.rejects(entry.load(A(ids.adm, 'institution_admin') as never, {}, new Date()), /date range/)
  await assert.rejects(load(A(ids.adm, 'institution_admin'), '2025-01-01', '2026-12-31'), /too many days/)
  void withTenant
})
