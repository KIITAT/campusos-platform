import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { eq, sql } from 'drizzle-orm'
import { authDb, institutions, users } from '@campusos/db'
import * as academic from '@campusos/module-academic/api'
import type { Actor } from './api'
import { readLandingChart } from './landing-chart'
import { pages } from './pages'

/** The Sessions landing chart (P2-27a step 4): sessions opened per IST day over 14 days including today. */

const SLUG = 'att-landing'
let inst = ''
const ids = { fac: '', fac2: '', adm: '', hod: '', stu: '', offering: '', room: '' }
const A = (id: string, role: Actor['role']): Actor => ({ id, role, institutionId: inst })
const NOW = new Date('2026-11-13T05:00:00Z')

async function session(openedBy: string, at: string, closed: boolean) {
  await academic.createSlot(A(ids.adm, 'institution_admin'), { offeringId: ids.offering, roomId: ids.room, dayOfWeek: 1, startsAt: '09:00', endsAt: '10:00' }).catch(() => null)
  const [s] = (await authDb.execute(sql`select id from academic_slots where offering_id = ${ids.offering}::uuid limit 1`)).rows as { id: string }[]
  await authDb.execute(sql`insert into attendance_sessions (institution_id, slot_id, offering_id, opened_by, token_secret, opened_at, closed_at)
    values (${inst}::uuid, ${s!.id}::uuid, ${ids.offering}::uuid, ${openedBy}, 'x', ${at}::timestamptz, ${closed ? at : null}::timestamptz)`)
}

before(async () => {
  const [i] = await authDb.insert(institutions).values({ slug: SLUG, name: 'Landing Att', allowedEmailDomains: ['attl.test'] }).returning({ id: institutions.id })
  inst = i!.id
  const people = await authDb.insert(users).values([
    { email: 'f@attl.test', institutionId: inst, role: 'faculty', name: 'Fac' },
    { email: 'f2@attl.test', institutionId: inst, role: 'faculty', name: 'Fac2' },
    { email: 'adm@attl.test', institutionId: inst, role: 'institution_admin', name: 'Adm' },
    { email: 'h@attl.test', institutionId: inst, role: 'hod', name: 'Hod' },
    { email: 's@attl.test', institutionId: inst, role: 'student', name: 'Stu' },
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
  await session(ids.fac, '2026-11-10T18:29:59Z', true) // 10 Nov 23:59 IST
  await session(ids.fac, '2026-11-10T18:30:00Z', true) // 11 Nov 00:00 IST
  await session(ids.fac, '2026-11-11T05:00:00Z', false) // still open counts
  await session(ids.fac2, '2026-11-12T05:00:00Z', true)
  await session(ids.fac, '2026-10-30T05:00:00Z', true) // before the window
})
after(async () => { await authDb.delete(institutions).where(eq(institutions.slug, SLUG)) })

const count = (rows: readonly { day: string; sessions: number }[], day: string) => rows.find((r) => r.day === day)?.sessions

test('14 IST days including today, 18:29 and 18:30 UTC on different days, open sessions counted, zero days filled', async () => {
  const rows = await readLandingChart(A(ids.adm, 'institution_admin'), NOW)
  assert.equal(rows.length, 14)
  assert.deepEqual([rows[0]!.day, rows.at(-1)!.day], ['2026-10-31', '2026-11-13'])
  assert.deepEqual(['2026-11-10', '2026-11-11', '2026-11-12', '2026-11-13'].map((d) => count(rows, d)), [1, 2, 1, 0])
  assert.equal(count(rows, '2026-10-30'), undefined)
})

test('a teacher sees only their own sessions; a student and a reader outside the tenant get nothing', async () => {
  assert.deepEqual((await readLandingChart(A(ids.fac, 'faculty'), NOW)).filter((r) => r.sessions).map((r) => [r.day, r.sessions]), [['2026-11-10', 1], ['2026-11-11', 2]])
  assert.deepEqual((await readLandingChart(A(ids.fac2, 'faculty'), NOW)).filter((r) => r.sessions).map((r) => [r.day, r.sessions]), [['2026-11-12', 1]])
  await assert.rejects(readLandingChart(A(ids.stu, 'student'), NOW), /not permitted/)
  await assert.rejects(readLandingChart({ ...A(ids.adm, 'institution_admin'), institutionId: null } as never, NOW), /not permitted/)
})

test('the page loads the chart only when asked and draws it only with its key', async () => {
  const page = pages.find((p) => p.path === '/')!
  const req = new Request('http://x/')
  assert.deepEqual(await page.loadChartBlocks!(A(ids.adm, 'institution_admin') as never, req, []), {})
  assert.deepEqual(Object.keys(await page.loadChartBlocks!(A(ids.adm, 'institution_admin') as never, req, ['sessions-by-day'])), ['p227_sessions_by_day'])
  const chart = (d: Record<string, unknown>) => page.sections(d).find((s) => s.kind === 'chart')
  assert.equal(chart({}), undefined)
  assert.deepEqual(chart({ p227_sessions_by_day: [] }), { kind: 'chart', id: 'sessions-by-day', title: 'Sessions opened in the last 14 days', type: 'line', rows: 'p227_sessions_by_day',
    x: 'day', unit: 'number', series: [{ key: 'sessions', label: 'Sessions' }], empty: 'No data for these filters.' })
})
