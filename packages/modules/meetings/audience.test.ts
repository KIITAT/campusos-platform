import { after, before, test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { sql } from 'drizzle-orm'
import { exportSubject, withTenant } from '@campusos/db'
import { academy, at, cleanup, college, ownerClient, refused } from './fixtures.test'
import { cancelMeeting, createMeeting, invite, joinMeeting, listMeetings, meetingView, sectionChoices, setSettings, studentChoices, uninvite, updateMeeting } from './api'
import { childrenIds, reasonSql, recipients } from './api/core'
import { pages } from './pages'
import { routes } from './routes'

const LINK = 'https://zoom.us/j/98765432123?pwd=MARKER7f3a'
let owner: Awaited<ReturnType<typeof ownerClient>>
/** This file also runs on a database without the parents module (install-alone). */
let parents = true
before(async () => {
  owner = await ownerClient()
  parents = (await owner.query(`select to_regprocedure('public.campusos_guardians_of(text[])') is not null as ok`)).rows[0]!.ok === true
})
after(async () => { await cleanup(); await owner.end() })

/*
 * 0 administrator, 1 teacher of the class, 2 another teacher, 3 pupil of the class, 4 parent of 3,
 * 5 pupil of another class, 6 parent of 5, 7 second pupil of the class, 8 parent of 7, 9 pupil of no class.
 */
async function school() {
  const c = await college(['institution_admin', 'faculty', 'faculty', 'student', 'parent', 'student', 'parent', 'student', 'parent', 'student'])
  await setSettings(c.actor(0), { timeZone: 'UTC' })
  const id = (i: number) => c.people[i]!.id
  // The parents module is switched on for the institution, not only installed.
  await owner.query(`insert into institution_modules (institution_id, module_id, enabled, enabled_at) values ($1, 'parents', true, now())`, [c.id])
  const a = await academy(owner, c, { faculty: id(1), student: id(3), parent: parents ? id(4) : undefined })
  const one = async (text: string, values: unknown[]) => (await owner.query(text, values)).rows[0]!.id as string
  const other = await one(`insert into academic_sections (institution_id, program_id, label, admission_year) values ($1, $2, 'B', 2026) returning id`, [c.id, a.program])
  await owner.query(`insert into academic_offerings (institution_id, term_id, course_id, section_id, faculty_user_id) values ($1, $2, $3, $4, $5)`, [c.id, a.term, a.course, other, id(2)])
  const member = (section: string, i: number) => owner.query(`insert into academic_section_members (institution_id, section_id, user_id) values ($1, $2, $3)`, [c.id, section, id(i)])
  const leave = (section: string, i: number) => owner.query(`delete from academic_section_members where section_id = $1 and user_id = $2`, [section, id(i)])
  await member(other, 5)
  await member(a.section, 7)
  if (parents) {
    for (const [parent, pupil] of [[6, 5], [8, 7]] as const) {
      await owner.query(`insert into parent_links (institution_id, parent_id, student_id, relation, verified_at) values ($1, $2, $3, 'father', now())`, [c.id, id(parent), id(pupil)])
    }
  }
  return { c, id, section: a.section, other, term: a.term, member, leave }
}
type School = Awaited<ReturnType<typeof school>>
const make = (s: School, who: number, audience: Record<string, unknown>) =>
  createMeeting(s.c.actor(who), { title: 'Class', link: LINK, startsAt: at(5), endsAt: at(65), ...audience }).then((m) => m.id)
const join = (s: School, i: number, meetingId: string) => joinMeeting(s.c.actor(i), { meetingId })
const gets = async (s: School, i: number, id: string) => assert.equal((await join(s, i, id)).url, LINK, `person ${i}`)
const gone = async (s: School, i: number, id: string) => {
  await assert.rejects(join(s, i, id), refused(404, 'not_found'), `person ${i}`)
  await assert.rejects(meetingView(s.c.actor(i), id), refused(404, 'not_found'), `person ${i}`)
}
const safeguarded = async (id: string) => (await owner.query('select safeguarded from meetings where id = $1', [id])).rows[0]!.safeguarded
const needsParents = (t: TestContext) => {
  if (!parents) t.skip('needs the parents module')
  return !parents
}
const notTheirs = refused(403, 'not_your_student')

test('a pupil of the class joins, a pupil of another class gets not_found', async () => {
  const s = await school()
  const id = await make(s, 1, { sectionId: s.section, students: 'on' })
  await gets(s, 3, id)
  await gone(s, 5, id)
  await gone(s, 9, id)
  assert.equal(await safeguarded(id), true)
  const told = (await owner.query('select user_id from notifications where institution_id = $1', [s.c.id])).rows.map((r) => r.user_id).sort()
  assert.deepEqual(told, [s.id(3), s.id(7)].sort())
})

test('a pupil who joined the class after the invitation can join, one who left cannot', async () => {
  const s = await school()
  const id = await make(s, 1, { sectionId: s.section, students: true })
  await gone(s, 9, id)
  await s.member(s.section, 9)
  await gets(s, 9, id)
  await s.leave(s.section, 3)
  await gone(s, 3, id)
})

test('a class parent joins only with a verified link', async (t) => {
  if (needsParents(t)) return
  const s = await school()
  const id = await make(s, 1, { sectionId: s.section, parents: 'on' })
  await gets(s, 4, id)
  await gets(s, 8, id)
  await gone(s, 6, id)
  await gone(s, 3, id) // the pupils were not invited
  await owner.query('update parent_links set verified_at = null where parent_id = $1', [s.id(4)])
  await gone(s, 4, id)
})

test('a parent whose child turned 18 and did not keep the link gets not_found', async (t) => {
  if (needsParents(t)) return
  const s = await school()
  const id = await make(s, 1, { sectionId: s.section, parents: true })
  await owner.query(`update users set date_of_birth = current_date - interval '19 years' where id = $1`, [s.id(3)])
  await gone(s, 4, id)
  await owner.query('update parent_links set adult_confirmed_at = now() where parent_id = $1', [s.id(4)])
  await gets(s, 4, id)
})

test('parents of one student: the other parent of the class gets not_found', async (t) => {
  if (needsParents(t)) return
  const s = await school()
  const id = await make(s, 1, { studentId: s.id(3) })
  await gets(s, 4, id)
  await gone(s, 8, id)
  await gone(s, 3, id)
  assert.equal(await safeguarded(id), true)
})

test('a teacher cannot invite a class they do not teach', async () => {
  const s = await school()
  await assert.rejects(make(s, 1, { sectionId: s.other, students: true }), refused(403, 'not_your_section'))
  await assert.rejects(make(s, 1, { sectionId: s.other, students: true }), (e: Error) => e.message === 'You can invite only the classes that you teach.')
  const mine = await make(s, 1, { sectionId: s.section, students: true })
  await assert.rejects(invite(s.c.actor(1), { meetingId: mine, sectionId: s.other, students: true }), refused(403, 'not_your_section'))
  // The class teacher and an administrator may.
  await owner.query('update academic_sections set class_teacher_id = $1 where id = $2', [s.id(1), s.other])
  await make(s, 1, { sectionId: s.other, students: true })
  await make(s, 0, { sectionId: s.section, students: true })
  assert.equal((await owner.query('select count(*)::int as n from meetings where institution_id = $1', [s.c.id])).rows[0]!.n, 3)
})

test("an administrator cannot name another institution's class or pupil", async () => {
  const s = await school(), away = await school()
  await assert.rejects(make(s, 0, { sectionId: away.section, students: true }), refused(403, 'not_your_section'))
  await assert.rejects(make(s, 0, { sectionId: 'nope', students: true }), refused(403, 'not_your_section'))
  if (parents) await assert.rejects(make(s, 0, { studentId: away.id(3) }), notTheirs)
  assert.equal((await owner.query('select count(*)::int as n from meetings_invites where institution_id = $1', [s.c.id])).rows[0]!.n, 0)
})

test("a teacher of last term's offering cannot invite", async () => {
  const s = await school()
  await owner.query('update academic_terms set starts_on = current_date - 90, ends_on = current_date - 1 where id = $1', [s.term])
  await assert.rejects(make(s, 1, { sectionId: s.section, students: true }), refused(403, 'not_your_section'))
  assert.deepEqual(await sectionChoices(s.c.actor(1)), [])
})

test("last term's teacher cannot invite one student's parents", async (t) => {
  if (needsParents(t)) return
  const s = await school()
  await owner.query('update academic_terms set starts_on = current_date - 90, ends_on = current_date - 1 where id = $1', [s.term])
  await assert.rejects(make(s, 1, { studentId: s.id(3) }), notTheirs)
  await assert.rejects(make(s, 1, { studentId: s.id(3) }), (e: Error) => e.message === 'You can invite only the parents of students you teach.')
  await make(s, 0, { studentId: s.id(3) })
  await assert.rejects(make(s, 0, { studentId: s.id(1) }), notTheirs) // not a student
})

test('a meeting with a class is seen and joined by an administrator, and that is in the audit log', async () => {
  const s = await school()
  const id = await make(s, 1, { sectionId: s.section, students: true })
  assert.equal((await meetingView(s.c.actor(0), id)).reason, 'admin')
  await gets(s, 0, id)
  await gone(s, 2, id)
  const audit = (await owner.query(`select actor_id from audit_log where institution_id = $1 and action = 'meeting.admin-joined'`, [s.c.id])).rows
  assert.deepEqual(audit.map((r) => r.actor_id), [s.id(0)])
  // Once it had children it stays safeguarded.
  const row = (await meetingView(s.c.actor(1), id)).invites![0]!
  await uninvite(s.c.actor(1), { inviteId: row.id })
  assert.equal(await safeguarded(id), true)
})

test('a pupil can be invited by no route on their own', async () => {
  const s = await school()
  await assert.rejects(make(s, 1, { emails: s.c.people[3]!.email }), refused(400, 'unknown_people'))
  if (!parents) return
  const id = await make(s, 1, { studentId: s.id(3) })
  await gone(s, 3, id)
  await gets(s, 4, id)
})

test('a class without a tick, or a tick without a class, invites nobody', async () => {
  const s = await school()
  for (const audience of [{ sectionId: s.section }, { students: true }, { parents: true }, { sectionId: s.section, emails: s.c.people[2]!.email }, { students: true, emails: s.c.people[2]!.email }]) {
    await assert.rejects(make(s, 1, audience), refused(400, 'nobody_invited'), JSON.stringify(Object.keys(audience)))
  }
  // A form sends untouched fields as empty texts and boxes not ticked not at all.
  await make(s, 1, { sectionId: '', studentId: '', emails: s.c.people[2]!.email })
})

test('a parent sees neither the other invited families nor who opened', async (t) => {
  if (needsParents(t)) return
  const s = await school()
  const id = await make(s, 1, { sectionId: s.section, parents: true })
  await invite(s.c.actor(1), { meetingId: id, studentId: s.id(3) })
  await gets(s, 8, id)
  const seen = await meetingView(s.c.actor(4), id)
  assert.equal(seen.invites, undefined)
  assert.equal(seen.opens, undefined)
  assert.ok(!JSON.stringify([seen, await listMeetings(s.c.actor(4)), await exportSubject(s.c.id, s.id(4))]).includes('User 8'))
  assert.deepEqual((await meetingView(s.c.actor(1), id)).invites!.map((i) => i.who).sort(), ['Parents of P A (2026)', 'Parents of User 3'])
})

test('a promoted section invites nobody', async () => {
  const s = await school()
  const id = await make(s, 1, { sectionId: s.section, students: true })
  await owner.query(`update academic_sections set school_promoted_at = now() - interval '2 days', class_teacher_id = $1 where id = $2`, [s.id(1), s.section])
  await gone(s, 3, id)
  for (const who of [0, 1]) await assert.rejects(make(s, who, { sectionId: s.section, students: true }), refused(403, 'not_your_section'))
  assert.deepEqual((await sectionChoices(s.c.actor(0))).map((c) => c.label), ['P B (2026)'])
  if (parents) await assert.rejects(make(s, 1, { studentId: s.id(3) }), notTheirs)
})

const search = (s: School, who: number, q: string) =>
  studentChoices(s.c.actor(who), new Request(`http://inst.test/api/v1/modules/meetings/student-choices?q=${encodeURIComponent(q)}`)).then((r) => r.hits.map((h) => h.id).sort())

test('the picker finds exactly the students whose parents may be invited', async () => {
  const s = await school()
  if (!parents) return assert.deepEqual(await search(s, 0, 'User'), [])
  assert.deepEqual(await search(s, 1, 'User'), [s.id(3), s.id(7)].sort())
  assert.deepEqual(await search(s, 2, 'User'), [s.id(5)])
  assert.deepEqual(await search(s, 0, 'User'), [3, 5, 7, 9].map(s.id).sort())
  for (const who of [1, 2]) {
    for (const i of [3, 5, 7, 9]) {
      const found = (await search(s, who, `User ${i}`)).includes(s.id(i))
      if (found) await make(s, who, { studentId: s.id(i) })
      else await assert.rejects(make(s, who, { studentId: s.id(i) }), notTheirs, `${who} ${i}`)
    }
  }
  await assert.rejects(search(s, 3, 'User'), refused(403, 'forbidden'))
})

test('an administrator finds a past meeting with a class, and no past staff-only meeting of others', async () => {
  const s = await school()
  const withClass = await make(s, 1, { sectionId: s.section, students: true })
  const staffOnly = await make(s, 1, { emails: s.c.people[2]!.email })
  for (const [id, days] of [[withClass, 3], [staffOnly, 2]] as const) {
    await owner.query(`update meetings set starts_at = now() - make_interval(days => $2), ends_at = now() - make_interval(days => $2) + interval '1 hour', url = null where id = $1`, [id, days])
  }
  const past = async (who: number) => (await listMeetings(s.c.actor(who), { past: true })).map((m) => m.id)
  assert.deepEqual(await listMeetings(s.c.actor(0)), [])
  assert.deepEqual(await past(0), [withClass])
  assert.deepEqual(await past(1), [staffOnly, withClass]) // newest first
  assert.deepEqual(await past(2), []) // invited, not the host
  assert.deepEqual(await past(3), [])
  const route = routes.find((r) => r.method === 'GET' && r.path === '/meetings')!
  const got = await route.handler(s.c.actor(0), new Request('http://inst.test/api/v1/modules/meetings/meetings?past=1')) as { id: string }[]
  assert.deepEqual(got.map((m) => m.id), [withClass])
  assert.ok((await render(s, 0, '/')).includes('Past meetings'))
  assert.ok(!(await render(s, 3, '/')).includes('Past meetings'))
})

async function render(s: School, i: number, path: string, query = '') {
  const page = pages.find((p) => p.path === path)!
  const data = await page.load(s.c.actor(i), new Request(`http://inst.test/m/meetings${path}${query}`))
  return JSON.stringify([data, page.sections(data)])
}
const CREATOR = 'Keep the waiting room on. Do not record children unless your organisation has told the parents and has a rule for it. Never use a personal room.'
const INVITED = 'This meeting takes place in Zoom, outside Pixan. Zoom sees your name, picture and voice under your organisation’s agreement with it. Ask the organiser whether it is recorded. Under 18: join only with a parent’s or guardian’s knowledge.'
type Form = { kind: string; path?: string; note?: string; fields?: { name: string }[] }
async function formOf(s: School, i: number) {
  const page = pages.find((p) => p.path === '/')!
  const data = await page.load(s.c.actor(i), new Request('http://inst.test/m/meetings'))
  return (page.sections(data) as Form[]).find((x) => x.kind === 'form' && x.path === '/meetings')!
}

test('the pages offer a class to those who teach one, and say the notices', async () => {
  const s = await school()
  const names = (f: Form) => f.fields!.map((x) => x.name).filter((n) => ['sectionId', 'students', 'parents', 'studentId'].includes(n))
  const teacher = await formOf(s, 1)
  assert.deepEqual(names(teacher), parents ? ['sectionId', 'students', 'parents', 'studentId'] : ['sectionId', 'students'])
  assert.equal(teacher.note, CREATOR)
  // A member of staff without a class sees no class fields.
  await owner.query(`update users set role = 'accounts_staff' where id = $1`, [s.id(2)])
  await owner.query('update academic_offerings set faculty_user_id = null where faculty_user_id = $1', [s.id(2)])
  assert.deepEqual(names(await formOf(s, 2)), [])
  const id = await make(s, 1, { sectionId: s.section, students: true })
  assert.ok((await render(s, 3, '/meeting', `?id=${id}`)).includes(INVITED))
  const host = await render(s, 1, '/meeting', `?id=${id}`)
  assert.ok(host.includes('"name":"sectionId"') && host.includes('Students of P A (2026)'))
})

test('the parent options are there only with the parents module', async () => {
  const s = await school()
  assert.equal((await formOf(s, 0)).fields!.some((f) => f.name === 'parents'), parents)
  if (parents) return
  await assert.rejects(make(s, 1, { sectionId: s.section, parents: true }), refused(400, 'nobody_invited'))
  await assert.rejects(make(s, 1, { sectionId: s.section, students: true, parents: true }), refused(400, 'nobody_invited'))
  await assert.rejects(make(s, 0, { studentId: s.id(3) }), refused(400, 'nobody_invited'))
  await make(s, 1, { sectionId: s.section, students: true })
})

test('an administrator who was also invited still finds the past meeting with a class', async () => {
  const s = await school()
  const byAddress = await make(s, 1, { sectionId: s.section, students: true, emails: s.c.people[0]!.email })
  await owner.query(`update users set role = 'institution_admin' where id = $1`, [s.id(2)])
  const byAllStaff = await make(s, 0, { sectionId: s.section, students: true, allStaff: true })
  const staffOnly = await make(s, 1, { emails: s.c.people[0]!.email })
  for (const [id, days] of [[byAddress, 3], [byAllStaff, 2], [staffOnly, 1]] as const) {
    await owner.query(`update meetings set starts_at = now() - make_interval(days => $2), ends_at = now() - make_interval(days => $2) + interval '1 hour', url = null where id = $1`, [id, days])
  }
  const past = async (who: number) => (await listMeetings(s.c.actor(who), { past: true })).map((m) => m.id)
  assert.deepEqual(await past(0), [byAllStaff, byAddress])
  assert.deepEqual(await past(2), [byAllStaff, byAddress]) // an administrator invited with all staff; no staff-only meeting
})

test('the form that invites more says the notice for the organiser too', async () => {
  const s = await school()
  const id = await make(s, 1, { sectionId: s.section, students: true })
  const page = pages.find((p) => p.path === '/meeting')!
  const data = await page.load(s.c.actor(1), new Request(`http://inst.test/m/meetings/meeting?id=${id}`))
  assert.equal((page.sections(data) as Form[]).find((x) => x.kind === 'form' && x.path === '/invite')!.note, CREATOR)
})

// ---- the fix round of cut b ---------------------------------------------------

/** The people the job and the notices would tell, and the people whose reason to see the meeting is the invitation. */
async function toldAndInvited(s: School, meetingId: string) {
  return withTenant(s.c.id, async (tx) => {
    const told = (await recipients(tx, s.c.id, meetingId, 'UTC')).sort()
    const invited: string[] = []
    for (const person of s.c.people) {
      const role = (await owner.query('select role from users where id = $1', [person.id])).rows[0]!.role as 'student'
      const children = role === ('parent' as string) ? await childrenIds(tx, s.c.id, person.id) : []
      const [row] = (await tx.execute(sql`select ${reasonSql(person.id, role, children, 'UTC')} as reason from meetings m where m.id = ${meetingId}`)).rows as { reason: string | null }[]
      if (row!.reason === 'invited') invited.push(person.id)
    }
    return { told, invited: invited.sort() }
  })
}

test('the people told are exactly those whose reason is the invitation, for all five kinds and a promoted class', async () => {
  const s = await school()
  const expected: [string, Record<string, unknown>, number, number[]][] = [
    ['user', { emails: s.c.people[2]!.email }, 1, [2]],
    ['all_staff', { allStaff: true }, 0, [1, 2]],
    ['section', { sectionId: s.section, students: true }, 1, [3, 7]],
    ...(parents ? [
      ['section_parents', { sectionId: s.section, parents: true }, 1, [4, 8]],
      ['student_parents', { studentId: s.id(3) }, 1, [4]],
    ] as [string, Record<string, unknown>, number, number[]][] : []),
  ]
  for (const [kind, audience, host, people] of expected) {
    const got = await toldAndInvited(s, await make(s, host, audience))
    const want = people.map(s.id).sort()
    assert.deepEqual(got.told, want, `told, ${kind}`)
    assert.deepEqual(got.invited, want, `invited, ${kind}`)
  }
  const id = await make(s, 1, { sectionId: s.section, students: true, parents: parents || undefined })
  await owner.query(`update academic_sections set school_promoted_at = now() - interval '2 days' where id = $1`, [s.section])
  assert.deepEqual(await toldAndInvited(s, id), { told: [], invited: [] })
})

const adminJoined = async (s: School) =>
  (await owner.query(`select actor_id from audit_log where institution_id = $1 and action = 'meeting.admin-joined'`, [s.c.id])).rows.map((r) => r.actor_id)

test('an administrator who is also invited is in the audit log when joining a meeting with children', async () => {
  const s = await school()
  const id = await make(s, 1, { sectionId: s.section, students: true, emails: s.c.people[0]!.email })
  await gets(s, 0, id)
  assert.deepEqual(await adminJoined(s), [s.id(0)])
  // Not for the host, and not where no child is invited.
  await gets(s, 0, await make(s, 0, { sectionId: s.section, students: true }))
  await gets(s, 0, await make(s, 1, { emails: s.c.people[0]!.email }))
  assert.deepEqual(await adminJoined(s), [s.id(0)])
})

test('the teacher is told what an administrator does to the meeting', async () => {
  const s = await school()
  const id = await make(s, 1, { sectionId: s.section, students: true })
  const titles = async () => (await owner.query(`select title, body from notifications where institution_id = $1 and user_id = $2 order by created_at, id`, [s.c.id, s.id(1)])).rows
  const expect = async (n: number, title: RegExp) => {
    const rows = await titles()
    assert.equal(rows.length, n)
    assert.match(String(rows.at(-1)!.title), title)
    assert.ok(!JSON.stringify(rows).includes('MARKER7f3a'))
  }
  await updateMeeting(s.c.actor(0), { meetingId: id, startsAt: at(100), endsAt: at(160) })
  await expect(1, /changed/)
  await updateMeeting(s.c.actor(0), { meetingId: id, link: 'https://zoom.us/j/11111111111' })
  await expect(2, /changed/)
  await invite(s.c.actor(0), { meetingId: id, sectionId: s.other, students: true })
  await expect(3, /invitations changed/)
  const row = (await meetingView(s.c.actor(0), id)).invites!.find((i) => i.who.includes('P B'))!
  await uninvite(s.c.actor(0), { inviteId: row.id })
  await expect(4, /invitations changed/)
  await cancelMeeting(s.c.actor(0), { meetingId: id })
  await expect(5, /cancelled/)
  // The host's own changes are not sent to the host.
  const own = await make(s, 1, { sectionId: s.section, students: true })
  await updateMeeting(s.c.actor(1), { meetingId: own, startsAt: at(100), endsAt: at(160) })
  await cancelMeeting(s.c.actor(1), { meetingId: own })
  assert.equal((await titles()).length, 5)
})

async function inPast(id: string, days: number) {
  await owner.query(`update meetings set starts_at = date_trunc('day', now()) - make_interval(days => $2) + interval '9 hours', ends_at = date_trunc('day', now()) - make_interval(days => $2) + interval '10 hours', url = null where id = $1`, [id, days])
}
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10)

test('past and coming meetings can be looked for from a date, and continued after the last one', async () => {
  const s = await school()
  const old = await make(s, 1, { sectionId: s.section, students: true })
  const recent = await make(s, 1, { sectionId: s.section, students: true })
  await inPast(old, 10)
  await inPast(recent, 2)
  const soon = await make(s, 1, { sectionId: s.section, students: true })
  const later = await createMeeting(s.c.actor(1), { title: 'Class', link: LINK, startsAt: at(20 * 1440), endsAt: at(20 * 1440 + 60), sectionId: s.section, students: true }).then((m) => m.id)
  const list = async (options: Record<string, unknown>) => (await listMeetings(s.c.actor(0), options)).map((m) => m.id)
  assert.deepEqual(await list({ past: true }), [recent, old])
  assert.deepEqual(await list({ past: true, from: day(-5) }), [old])
  assert.deepEqual(await list({ past: true, from: day(-10) }), [old])
  assert.deepEqual(await list({ past: true, after: recent }), [old])
  assert.deepEqual(await list({}), [soon, later])
  assert.deepEqual(await list({ from: day(10) }), [later])
  assert.deepEqual(await list({ after: soon }), [later])
  // A date that is none is as if not given.
  for (const from of ['2027-13-45', 'x', '0000-01-01']) assert.deepEqual(await list({ past: true, from }), [recent, old])
  assert.deepEqual(await list({ after: 'x' }), [soon, later])
  const route = routes.find((r) => r.method === 'GET' && r.path === '/meetings')!
  const got = await route.handler(s.c.actor(0), new Request(`http://inst.test/api/v1/modules/meetings/meetings?past=1&from=${day(-5)}`)) as { id: string }[]
  assert.deepEqual(got.map((m) => m.id), [old])
  const page = await render(s, 0, '/', `?pastFrom=${day(-5)}`)
  assert.ok(page.includes(old) && !page.includes(recent))
  assert.ok((await render(s, 0, '/', `?from=${day(10)}`)).includes(later))
})

test('a full list offers the next one', async () => {
  const s = await school()
  const id = await make(s, 1, { sectionId: s.section, students: true })
  await inPast(id, 2)
  await owner.query(`insert into meetings (institution_id, title, host_id, provider, starts_at, ends_at, safeguarded)
    select institution_id, title, host_id, provider, starts_at, ends_at, safeguarded from meetings, generate_series(1, 100) where id = $1`, [id])
  const first = await listMeetings(s.c.actor(0), { past: true })
  assert.equal(first.length, 100)
  assert.ok((await render(s, 0, '/')).includes(`?pastAfter=${first.at(-1)!.id}`))
  const rest = await listMeetings(s.c.actor(0), { past: true, after: first.at(-1)!.id } as { past: boolean })
  assert.equal(rest.length, 1)
  assert.ok(!first.some((m) => m.id === rest[0]!.id))
})

test('the sentences about who was told and who joined are true', async () => {
  const s = await school()
  const made = await createMeeting(s.c.actor(1), { title: 'Class', link: LINK, startsAt: at(5), endsAt: at(65), sectionId: s.section, students: true })
  assert.equal(made.notice, 'Saved. Everybody who can join has been told.')
  assert.equal((await invite(s.c.actor(1), { meetingId: made.id, emails: s.c.people[2]!.email })).notice, 'Saved. Everybody who can join has been told.')
  assert.ok((await render(s, 1, '/meeting', `?id=${made.id}`)).includes('Nobody has pressed Join yet.'))
  await inPast(made.id, 100)
  const page = await render(s, 1, '/meeting', `?id=${made.id}`)
  assert.ok(page.includes('Nobody is recorded. These records are kept 90 days.') && !page.includes('Nobody has pressed Join yet.'))
})

const CANCEL_ONLY = 'You may no longer invite this class or these parents, so you can remove invitations or cancel this meeting, but not change its title, note, time or link, or invite anybody else. A subject teacher counts as teaching only during a term, so in the holidays ask an administrator.'
type Titled = { title?: string; fields?: { name: string }[] }
async function meetingForms(s: School, i: number, id: string) {
  const page = pages.find((p) => p.path === '/meeting')!
  const data = await page.load(s.c.actor(i), new Request(`http://inst.test/m/meetings/meeting?id=${id}`))
  return (page.sections(data) as (Titled & { kind: string })[]).filter((x) => x.kind === 'form')
}

test('a host who may no longer invite the class or the parents can only cancel', async () => {
  const s = await school()
  const audiences = [{ sectionId: s.section, students: true }, ...(parents ? [{ studentId: s.id(3) }] : [])]
  const made: string[] = []
  for (const audience of audiences) made.push(await make(s, 1, audience))
  // The administrator adds another class: that does not take the meeting away from its host.
  const mine = await make(s, 1, { sectionId: s.section, students: true })
  await invite(s.c.actor(0), { meetingId: made[0]!, sectionId: s.other, students: true })
  await updateMeeting(s.c.actor(1), { meetingId: made[0]!, startsAt: at(100), endsAt: at(160) })
  await owner.query('update academic_offerings set faculty_user_id = $1 where section_id = $2', [s.id(2), s.section])
  const no = (e: Error) => e.message === CANCEL_ONLY && refused(403, 'cancel_only')(e)
  for (const id of [...made, mine]) {
    const invited = (await meetingView(s.c.actor(1), id)).invites![0]!
    await assert.rejects(updateMeeting(s.c.actor(1), { meetingId: id, startsAt: at(200), endsAt: at(260) }), no)
    await assert.rejects(updateMeeting(s.c.actor(1), { meetingId: id, link: 'https://zoom.us/j/11111111111' }), no)
    await assert.rejects(invite(s.c.actor(1), { meetingId: id, emails: s.c.people[2]!.email }), no)
    await assert.rejects(updateMeeting(s.c.actor(1), { meetingId: id, title: 'Call me on 98' }), no)
    await assert.rejects(updateMeeting(s.c.actor(1), { meetingId: id, note: 'Call me on 98' }), no)
    assert.deepEqual((await meetingForms(s, 1, id)).map((f) => f.title), ['Remove an invitation', 'Cancel'])
    assert.ok((await render(s, 1, '/meeting', `?id=${id}`)).includes(CANCEL_ONLY))
    assert.ok(invited.id)
  }
  // The host may always remove an invitation; once the one that is out of date is gone, the rest is theirs again.
  for (const id of [...made, mine]) {
    const view = await meetingView(s.c.actor(1), id)
    const stale = view.invites!.find((i) => !i.who.includes('P B'))!
    await uninvite(s.c.actor(1), { inviteId: stale.id })
    await updateMeeting(s.c.actor(1), { meetingId: id, title: 'Moved to the new teacher' })
    assert.equal((await meetingView(s.c.actor(1), id)).cancelOnly, false)
  }
  // An administrator may still change it; the host may still cancel.
  await updateMeeting(s.c.actor(0), { meetingId: mine, startsAt: at(300), endsAt: at(360) })
  for (const id of made) await cancelMeeting(s.c.actor(1), { meetingId: id })
})

test('a class without a box ticked says which boxes', async () => {
  const s = await school()
  await assert.rejects(make(s, 1, { sectionId: s.section }), (e: Error) => e.message === 'Tick Students or Parents for this class.')
  await assert.rejects(make(s, 1, { students: true }), (e: Error) => e.message === 'Choose who to invite.')
})

test('with the parents module switched off, parents are not offered, told or let in', async (t) => {
  if (needsParents(t)) return
  const s = await school()
  const id = await make(s, 1, { sectionId: s.section, students: true, parents: true })
  await invite(s.c.actor(1), { meetingId: id, studentId: s.id(3) })
  await gets(s, 4, id)
  await owner.query(`update institution_modules set enabled = false where institution_id = $1 and module_id = 'parents'`, [s.c.id])
  await gone(s, 4, id)
  assert.deepEqual(await listMeetings(s.c.actor(4)), [])
  assert.deepEqual((await toldAndInvited(s, id)).told, [s.id(3), s.id(7)].sort())
  assert.deepEqual((await formOf(s, 1)).fields!.map((f) => f.name).filter((n) => n === 'parents' || n === 'studentId'), [])
  assert.deepEqual(await search(s, 1, 'User'), [])
  await assert.rejects(make(s, 1, { sectionId: s.section, parents: true }), refused(400, 'nobody_invited'))
  await assert.rejects(make(s, 0, { studentId: s.id(3) }), refused(400, 'nobody_invited'))
  // A school still has classes, so the organiser is still told about recording children.
  assert.equal((await formOf(s, 1)).note, CREATOR)
})

test('a company sees neither the parents’ field nor the sentence about recording children', async () => {
  const c = await college(['institution_admin', 'faculty'])
  await setSettings(c.actor(0), { timeZone: 'UTC' })
  const form = await formOf({ c } as School, 0)
  assert.equal(form.note, 'Keep the waiting room on. Never use a personal room.')
  assert.ok(!form.fields!.some((f) => ['sectionId', 'students', 'parents', 'studentId'].includes(f.name)))
})

/** `count` more coming meetings like `id`, one every `step` minutes after it. */
const copies = (id: string, count: number, step: number) =>
  owner.query(`insert into meetings (institution_id, title, host_id, provider, starts_at, ends_at, safeguarded)
    select institution_id, title, host_id, provider, starts_at + make_interval(mins => n * $3), ends_at + make_interval(mins => n * $3), safeguarded
      from meetings, generate_series(1, $2) n where id = $1`, [id, count, step])
/** The query of the list page's link to the next list. */
const linkTo = async (s: School, param: 'after' | 'pastAfter') => {
  const page = pages.find((p) => p.path === '/')!
  const data = await page.load(s.c.actor(1), new Request('http://inst.test/m/meetings'))
  const links = page.sections(data).flatMap((x) => (x.kind === 'links' ? x.links : []))
  const href = links.map((l) => l.href).find((h) => new URL(h, 'http://inst.test').searchParams.has(param))!
  return new URL(href, 'http://inst.test').searchParams
}
const ownMeetings = async (s: School) => (await owner.query('select id from meetings where institution_id = $1', [s.c.id])).rows.map((r) => String(r.id))

test('"Later meetings" goes on from where the list ended, also when the last one shown was moved since', async () => {
  const s = await school()
  const id = await make(s, 1, { sectionId: s.section, students: true })
  await copies(id, 249, 10)
  const first = await listMeetings(s.c.actor(1))
  assert.equal(first.length, 200)
  const query = await linkTo(s, 'after')
  await owner.query(`update meetings set starts_at = starts_at + interval '60 days', ends_at = ends_at + interval '60 days' where id = $1`, [first.at(-1)!.id])
  const page = pages.find((p) => p.path === '/')!
  const next = await page.load(s.c.actor(1), new Request(`http://inst.test/m/meetings?${query}`)) as { meetings: { id: string }[] }
  const seen = new Set([...first, ...next.meetings].map((m) => m.id))
  assert.deepEqual((await ownMeetings(s)).filter((m) => !seen.has(m)), [])
  // The route takes the same two values; a start that is none is as if not given.
  const route = routes.find((r) => r.method === 'GET' && r.path === '/meetings')!
  const get = async (q: string) => (await route.handler(s.c.actor(1), new Request(`http://inst.test/api/v1/modules/meetings/meetings?${q}`)) as { id: string }[]).map((m) => m.id)
  assert.deepEqual(await get(`after=${query.get('after')}&afterStart=${encodeURIComponent(query.get('afterStart')!)}`), next.meetings.map((m) => m.id))
  for (const bad of ['x', '2027-13-45T00:00:00.000000Z', '2027-01-01T24:00:00.000000Z', '2027-01-01T10:00:99.000000Z']) {
    assert.ok((await get(`after=${first[0]!.id}&afterStart=${bad}`)).length > 0, bad)
  }
})

test('"Later" and "Earlier" lose nothing when many meetings start at the same moment', async () => {
  const s = await school()
  const id = await make(s, 1, { sectionId: s.section, students: true })
  await copies(id, 249, 0)
  const all = async (past: boolean, limit: number) => {
    const first = await listMeetings(s.c.actor(1), { past })
    assert.equal(first.length, limit)
    const query = await linkTo(s, past ? 'pastAfter' : 'after')
    const rest = await listMeetings(s.c.actor(1), { past, after: query.get(past ? 'pastAfter' : 'after'), afterStart: query.get(past ? 'pastAfterStart' : 'afterStart') })
    return [...first, ...rest].map((m) => m.id)
  }
  const coming = await all(false, 200)
  assert.equal(new Set(coming).size, 250)
  assert.equal(coming.length, 250)
  await owner.query(`update meetings set starts_at = now() - interval '2 days', ends_at = now() - interval '2 days' + interval '1 hour', url = null where institution_id = $1`, [s.c.id])
  await owner.query(`delete from meetings where institution_id = $1 and id in (select id from meetings where institution_id = $1 and id <> $2 order by id limit 100)`, [s.c.id, id])
  const past = await all(true, 100)
  assert.equal(new Set(past).size, 150)
  assert.equal(past.length, 150)
})
