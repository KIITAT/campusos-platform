import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { like } from 'drizzle-orm'
import { authDb, institutions, users } from '@campusos/db'
import * as academic from '@campusos/module-academic/api'
import { authorizeRoute } from '@campusos/module-framework'
import { registerAiTools } from '@campusos/module-framework/ai-tools'
import { attendanceRules, attendanceSummary, closeSession, myAttendance, openSession, override, setAttendanceRules, type Actor } from './api'
import { aiTools, projectors } from './ai-tools'
import { plugin } from './plugin'

/**
 * The attendance assistant tools (P2-25a1, pair 11): the institution's rule, and
 * a student's own summary and mark counts. Self tools bind the verified actor
 * and never take a student argument.
 */

let n = 0
const SLUG = 'att-ai-'

/** CS102: `held` sessions, the student present in `present` of them. MA201: one session, present. */
async function campus(held: number, present: number, minimum: number) {
  const tag = `${SLUG}${++n}`
  const [i] = await authDb.insert(institutions).values({ slug: tag, name: 'AI College', allowedEmailDomains: [`${tag}.test`] }).returning({ id: institutions.id })
  const id = i!.id
  const people = await authDb
    .insert(users)
    .values([
      { email: `adm@${tag}.test`, institutionId: id, role: 'institution_admin', name: 'Adm' },
      { email: `fac@${tag}.test`, institutionId: id, role: 'faculty', name: 'Fac' },
      { email: `s1@${tag}.test`, institutionId: id, role: 'student', name: 'Student One' },
      { email: `s2@${tag}.test`, institutionId: id, role: 'student', name: 'Student Two' },
    ])
    .returning({ id: users.id })
  const a = (k: number, role: Actor['role']): Actor => ({ id: people[k]!.id, role, institutionId: id })
  const admin = a(0, 'institution_admin')
  const faculty = a(1, 'faculty')
  const dept = await academic.createDepartment(admin, { code: 'CSE', name: 'Computing' })
  const prog = await academic.createProgram(admin, { departmentId: dept.id, code: 'BTCS', name: 'B.Tech', level: 'undergraduate', durationTerms: 8 })
  const term = await academic.createTerm(admin, { code: 'T1', name: 'Term 1', startsOn: '2026-07-01', endsOn: '2026-12-01' })
  await academic.setCurrentTerm(admin, { termId: term.id })
  const section = await academic.createSection(admin, { programId: prog.id, label: 'A', admissionYear: 2026 })
  for (const u of [people[2]!.id, people[3]!.id]) await academic.addSectionMember(admin, { sectionId: section.id, userId: u })
  const room = await academic.createRoom(admin, { code: 'LT-1' })
  const slots: string[] = []
  for (const [code, day] of [['CS102', 1], ['MA201', 2]] as const) {
    const course = await academic.createCourse(admin, { departmentId: dept.id, code, title: code, credits: 4 })
    const o = await academic.createOffering(admin, { termId: term.id, courseId: course.id, sectionId: section.id, facultyUserId: faculty.id })
    slots.push((await academic.createSlot(admin, { offeringId: o.id, roomId: room.id, dayOfWeek: day, startsAt: '09:00', endsAt: '10:00' })).id)
  }
  const student = a(2, 'student')
  const session = async (slot: string, mark: boolean) => {
    const s = await openSession(faculty, { slotId: slot })
    if (mark) await override(faculty, { sessionId: s.id, studentId: student.id, reason: 'marked for the assistant test' })
    await closeSession(faculty, { sessionId: s.id })
  }
  for (let k = 0; k < held; k++) await session(slots[0]!, k < present)
  await session(slots[1]!, true)
  await setAttendanceRules(admin, { minimumPercent: minimum, excusedCounts: true, timeZone: 'Asia/Kolkata' })
  return { id, admin, faculty, student, other: a(3, 'student') }
}

after(async () => {
  await authDb.delete(institutions).where(like(institutions.slug, `${SLUG}%`))
})

const project = (id: string, raw: unknown, args: Record<string, string | number> = {}) => projectors[id]!(raw, args)
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-/

test('the descriptors validate and register from a verified manifest', () => {
  assert.deepEqual(aiTools.map((t) => t.id), ['attendance_rules', 'attendance_summary', 'attendance_marks'])
  assert.deepEqual(registerAiTools(plugin, structuredClone(plugin.manifest)).map((t) => t.id), aiTools.map((t) => t.id))
  for (const id of ['attendance_summary', 'attendance_marks']) {
    const t = aiTools.find((x) => x.id === id)!
    assert.deepEqual(t.roles, ['student'])
    assert.equal(t.scope, 'self')
    assert.ok(!('studentId' in t.params), 'a self tool takes no student argument')
  }
})

test('attendance_rules reads the institution rule', async () => {
  const [one, two] = [await campus(4, 3, 75), await campus(2, 1, 80)]
  assert.deepEqual(project('attendance_rules', await attendanceRules(one.student)).rows, [[75, true, 'Asia/Kolkata']])
  assert.deepEqual(project('attendance_rules', await attendanceRules(two.faculty)).rows, [[80, true, 'Asia/Kolkata']])
})

test('attendance_summary keeps the source denominator, for the asking student only', async () => {
  const [one, two] = [await campus(4, 3, 75), await campus(2, 1, 75)]
  const a = project('attendance_summary', await attendanceSummary(one.student, one.student.id), { courseCode: 'cs102' })
  assert.deepEqual(a.rows, [['T1', 'CS102', 4, 3, 1, 75]])
  const all = project('attendance_summary', await attendanceSummary(one.student, one.student.id), { termCode: 't1' })
  assert.deepEqual(all.rows.map((r) => r[1]), ['CS102', 'MA201'])
  assert.deepEqual(project('attendance_summary', await attendanceSummary(one.student, one.student.id), { termCode: 'T9' }).rows, [])
  // The other tenant's student, same labels, different figures.
  assert.deepEqual(project('attendance_summary', await attendanceSummary(two.student, two.student.id), { courseCode: 'CS102' }).rows, [['T1', 'CS102', 2, 1, 1, 50]])
  // Another student's summary is refused by the source, so the host has nothing to hand over.
  await assert.rejects(() => attendanceSummary(one.other, one.student.id))
  assert.doesNotMatch(JSON.stringify(a), new RegExp(`${UUID.source}|teacher|excused|offeringId|Fac`))
})

test('attendance_marks counts the student’s own marks by course, with no session or time', async () => {
  const c = await campus(3, 2, 75)
  const raw = await myAttendance(c.student)
  assert.ok(JSON.stringify(raw).includes('markedAt'), 'the source carries session ids and times, so the whitelist matters')
  const out = project('attendance_marks', raw)
  assert.deepEqual(out.rows, [['CS102', 2], ['MA201', 1]])
  assert.deepEqual(project('attendance_marks', raw, { courseCode: 'ma201' }).rows, [['MA201', 1]])
  assert.deepEqual(project('attendance_marks', await myAttendance(c.other)).rows, [])
  assert.doesNotMatch(JSON.stringify(out), new RegExp(`${UUID.source}|markedAt|sessionId|method|manual`))
  assert.throws(() => project('attendance_marks', [{ courseCode: 1 }]), /shape/)
})

test('only a student reaches the self tools; faculty read the rule', () => {
  for (const t of aiTools) {
    const route = plugin.routes.find((r) => r.method === 'GET' && r.path === t.paths[0])!
    for (const r of t.roles) assert.equal(authorizeRoute(plugin.manifest, route, r), 'allow')
    if (t.id === 'attendance_marks') for (const r of ['faculty', 'hod', 'institution_admin', 'library_staff'] as const) assert.equal(authorizeRoute(plugin.manifest, route, r), 'deny')
  }
  assert.ok(aiTools.find((t) => t.id === 'attendance_rules')!.roles.includes('faculty'))
})
