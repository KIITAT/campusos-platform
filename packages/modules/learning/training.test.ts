import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { after, test } from 'node:test'
import type { PluginActor } from '@campusos/module-framework'
import { cleanup, company } from './fixtures.test'
import { addPeople, rows, today, type Co } from './training-fixtures.test'
import * as api from './api'

after(cleanup)

const code = (want: string) => (e: { code?: string; status?: number }) => e.code === want
const field = (name: string) => (e: { issues?: { path: unknown[] }[] }) => e.issues?.[0]?.path[0] === name

async function fire(c: Co, over: Record<string, unknown> = {}) {
  return (await api.addTraining(c.actor('admin'), { title: 'Fire safety', body: 'Walk to the yard', finish: 'self', days: 14, ...over })).id
}
const enrolments = (c: Co, trainingId: string) => rows(`select e.*, e.due_on::text as due, e.assigned_on::text as assigned
  from learn_enrolments e where e.training_id = $1 and e.institution_id = $2 order by e.person_name, e.created_at`, [trainingId, c.id])
const assign = async (c: Co, trainingId: string, group: string, over: Record<string, unknown> = {}, actor?: PluginActor) =>
  api.assign(actor ?? c.actor('admin'), { trainingId, group, dueOn: await today(c, 14), again: 'no', later: 'yes', ...over })
const takeOff = (id: unknown) => rows(`update learn_enrolments set cancelled_at = now(), cancel_reason = 'not needed there' where id = $1`, [id])

test('a company without any class assigns a department at once', async () => {
  const c = await company()
  const t = await fire(c)
  const choices = await api.groupChoices(c.actor('admin'))
  assert.deepEqual(choices.map((x) => x.value), ['all', 'department:kitchen', 'department:transport', 'designation:cook', 'designation:driver', 'designation:helper'])
  assert.deepEqual(choices.slice(0, 2).map((x) => x.label), ['Everybody (13)', 'Department: Kitchen (7)'])
  const done = await assign(c, t, 'department:kitchen')
  assert.equal(done.notice, 'Assigned to 7 people. 4 of them have no login; the office records them.')
  const made = await enrolments(c, t)
  assert.deepEqual(made.map((r) => r.person_name).sort(), ['Baker', 'Chef', 'Cleaner', 'Packer', 'Porter', 'Server', 'Washer'])
  assert.equal(made[0]!.due, await today(c, 14))
  assert.equal(made[0]!.assigned, await today(c))
  assert.equal((await rows(`select count(*)::int as n from notifications where institution_id = $1 and module_id = 'learning'`, [c.id]))[0]!.n, 3)
})

test('"today" is the institution\'s day, not the day of the server', async () => {
  const c = await company()
  // A zone whose day is not the server's UTC day at this hour.
  const zone = new Date().getUTCHours() >= 10 ? 'Pacific/Kiritimati' : 'Pacific/Pago_Pago'
  await rows('insert into institution_profile (institution_id, time_zone) values ($1, $2)', [c.id, zone])
  // Until finance and the profile are kept in step, finance's zone is what counts (core 0030).
  await rows('insert into finance_settings (institution_id, time_zone) values ($1, $2)', [c.id, zone])
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(new Date())
  assert.equal(await today(c), day)
  assert.notEqual(day, new Date().toISOString().slice(0, 10))
  const t = await fire(c)
  const before = new Date(Date.parse(day) - 86_400_000).toISOString().slice(0, 10)
  await assert.rejects(assign(c, t, 'all', { dueOn: before }), field('dueOn'))
  await assign(c, t, 'all', { dueOn: day })
  assert.equal((await enrolments(c, t))[0]!.assigned, day)
})

test('one call for 2,000 people is one insert', async () => {
  const c = await company()
  await addPeople(c, 2000)
  const t = await fire(c)
  const { Client } = createRequire(new URL('../../db/package.json', import.meta.url))('pg') as { Client: { prototype: { query: (...a: unknown[]) => unknown } } }
  const real = Client.prototype.query
  let statements = 0
  Client.prototype.query = function (this: unknown, ...a: unknown[]) { statements++; return real.apply(this, a) }
  try {
    await assign(c, t, 'all')
  } finally {
    Client.prototype.query = real
  }
  assert.ok(statements > 3 && statements < 40, `${statements} statements`)
  assert.equal((await enrolments(c, t)).length, 2013)
  assert.ok(Number((await rows('select count(*)::int as n from notifications where institution_id = $1', [c.id]))[0]!.n) <= 2007)
})

test('more than 5,000 people at once are refused', async () => {
  const c = await company()
  await addPeople(c, 5000)
  const t = await fire(c)
  await assert.rejects(assign(c, t, 'all'), code('too_many_people'))
  assert.equal((await enrolments(c, t)).length, 0)
})

test('twice at the same moment enrols nobody twice', async () => {
  const c = await company()
  const t = await fire(c)
  await Promise.all([assign(c, t, 'all'), assign(c, t, 'all')])
  assert.equal((await enrolments(c, t)).length, 13)
})

test('a login without a staff record is included; with one, once', async () => {
  const c = await company()
  const t = await fire(c)
  await assign(c, t, 'all')
  const made = await enrolments(c, t)
  const logins = made.map((r) => r.user_id).filter(Boolean)
  assert.equal(new Set(logins).size, logins.length)
  assert.deepEqual(logins.sort(), ['accounts', 'admin', 'chef', 'head', 'packer', 'porter', 'teacher'].map((w) => c.people[w]!.id).sort())
  assert.ok(made.some((r) => r.user_id === c.people.chef!.id && r.staff_id === c.staff.Chef))
})

test('somebody who joins later is added by the button; somebody taken off is not', async () => {
  const c = await company()
  const t = await fire(c, { days: 9 })
  await assign(c, t, 'department:kitchen')
  const cleaner = (await enrolments(c, t)).find((r) => r.person_name === 'Cleaner')!
  await takeOff(cleaner.id)
  await rows(`insert into hr_staff (institution_id, employee_code, name, designation, department, joined_on) values ($1, 'N1', 'Newcomer', 'Cook', 'KITCHEN', public.campusos_today())`, [c.id])
  assert.match((await api.addNewPeople(c.actor('admin'), { trainingId: t })).notice, /^Assigned to 1 person\. 1 of them has no login/)
  const after = await enrolments(c, t)
  assert.equal(after.find((r) => r.person_name === 'Newcomer')!.due, await today(c, 9))
  assert.equal(after.filter((r) => r.person_name === 'Cleaner').length, 1)
  // The entry is the memory: still there after the clean-up, so the person is still not added.
  await rows(`select dpdp_retention.purge_learning_training($1)`, [c.id])
  assert.equal((await api.addNewPeople(c.actor('admin'), { trainingId: t })).notice, 'Nobody new. Everyone in this group has it already.')

  assert.match((await assign(c, t, 'department:kitchen', { later: 'no' })).notice, /People who join this group later are no longer added\.$/)
  await rows(`insert into hr_staff (institution_id, employee_code, name, designation, department, joined_on) values ($1, 'N2', 'Later', 'Cook', 'Kitchen', public.campusos_today())`, [c.id])
  await api.addNewPeople(c.actor('admin'), { trainingId: t })
  assert.ok(!(await enrolments(c, t)).some((r) => r.person_name === 'Later'))
})

test('a renewed training makes a new row and leaves the old one byte for byte', async () => {
  const c = await company()
  const t = await fire(c)
  await assign(c, t, 'department:transport')
  const [one] = await enrolments(c, t)
  await rows(`update learn_enrolments set completed_on = public.campusos_today(), source = 'recorded', completed_revision = 1 where id = $1`, [one!.id])
  const old = (await rows('select to_jsonb(e)::text as j from learn_enrolments e where id = $1', [one!.id]))[0]!.j
  assert.equal((await assign(c, t, 'department:transport')).notice, 'Nobody new. Everyone in this group has it already.')
  assert.match((await assign(c, t, 'department:transport', { again: 'yes' })).notice, /^Assigned to 1 person\./)
  const now = await enrolments(c, t)
  assert.equal(now.filter((r) => r.person_name === one!.person_name).length, 2)
  assert.equal((await rows('select to_jsonb(e)::text as j from learn_enrolments e where id = $1', [one!.id]))[0]!.j, old)
})

test('single people are assigned by their ids, all or none', async () => {
  const c = await company()
  const t = await fire(c, { days: 3 })
  const admin = c.actor('admin')
  await assert.rejects(api.assignPeople(admin, { trainingId: t, ids: [`staff:${c.staff.Cleaner}`, `staff:${c.staff.Gone}`] }), code('no_longer_staff'))
  await assert.rejects(api.assignPeople(admin, { trainingId: t, ids: [`user:${c.people.student!.id}`] }), code('no_longer_staff'))
  assert.equal((await enrolments(c, t)).length, 0)
  await api.assignPeople(admin, { trainingId: t, ids: [`staff:${c.staff.Cleaner}`, `user:${c.people.teacher!.id}`, `staff:${c.staff.Chef}`] })
  const made = await enrolments(c, t)
  assert.deepEqual(made.map((r) => r.person_name).sort(), ['Chef', 'Cleaner', 'Person teacher'])
  assert.equal(made[0]!.due, await today(c, 3))
})

test('hr off falls back to logins; switching hr on afterwards enrols nobody twice', async () => {
  const c = await company()
  await rows(`update institution_modules set enabled = false where institution_id = $1 and module_id = 'hr'`, [c.id])
  const t = await fire(c)
  await assign(c, t, 'all')
  assert.equal((await enrolments(c, t)).length, 7)
  assert.deepEqual((await api.groupChoices(c.actor('admin'))).map((x) => x.value), ['all'])
  await rows(`update institution_modules set enabled = true where institution_id = $1 and module_id = 'hr'`, [c.id])
  await assign(c, t, 'all')
  const made = await enrolments(c, t)
  assert.equal(made.length, 13)
  const logins = made.map((r) => r.user_id).filter(Boolean)
  assert.equal(new Set(logins).size, logins.length)
})

test('a login linked to a staff record later is put on the entry at the next assignment', async () => {
  const c = await company()
  const t = await fire(c)
  await assign(c, t, 'department:transport')
  const [login] = await rows(`insert into users (id, institution_id, role, email, name) values (gen_random_uuid()::text, $1, 'faculty', 'd1@' || $2 || '.test', 'D') returning id`, [c.id, c.slug])
  await rows('update hr_staff set user_id = $1 where id = $2', [login!.id, c.staff['Driver one']])
  await assign(c, t, 'department:transport')
  const made = await enrolments(c, t)
  assert.equal(made.length, 2)
  assert.equal(made.find((r) => r.staff_id === c.staff['Driver one'])!.user_id, login!.id)
})

test('a teacher, a head and an accountant cannot assign', async () => {
  const c = await company()
  const t = await fire(c)
  for (const who of ['teacher', 'head', 'accounts']) {
    await assert.rejects(assign(c, t, 'all', {}, c.actor(who)), code('forbidden'), who)
    await assert.rejects(api.addTraining(c.actor(who), { title: 'x', finish: 'self', days: 1 }), code('forbidden'), who)
    await assert.rejects(api.groupChoices(c.actor(who)), code('forbidden'), who)
    await assert.rejects(api.assignPeople(c.actor(who), { trainingId: t, ids: [`staff:${c.staff.Chef}`] }), code('forbidden'), who)
    await assert.rejects(api.addNewPeople(c.actor(who), { trainingId: t }), code('forbidden'), who)
    await assert.rejects(api.closeTraining(c.actor(who), { trainingId: t, reason: 'no longer used' }), code('forbidden'), who)
  }
  // The row in `users` decides, not the session.
  await assert.rejects(assign(c, t, 'all', {}, { ...c.actor('teacher'), role: 'institution_admin' }), code('forbidden'))
  assert.equal((await enrolments(c, t)).length, 0)
})

test('the message holds neither title nor text of the training', async () => {
  const c = await company()
  const t = await fire(c, { title: 'Zanzibar title', body: 'Quokka text' })
  await assign(c, t, 'all')
  const sent = await rows(`select title, body, link from notifications where institution_id = $1`, [c.id])
  assert.equal(sent.length, 7)
  for (const n of sent) assert.deepEqual(n, { title: 'New training', body: 'You have a training to do. Open your training list to see it.', link: '/m/learning/training' })
  const audits = await rows(`select detail::text as d from audit_log where institution_id = $1 and action = 'learning.training_assigned'`, [c.id])
  assert.ok(audits.length === 1 && !/Cleaner|Person/.test(String(audits[0]!.d)))
})

test('adding, changing and closing keep the text each version had', async () => {
  const c = await company()
  const admin = { ...c.actor('admin'), idempotencyKey: 'add-training-1' }
  const input = { title: 'Fire safety', body: 'One', link: 'https://a.example/fire', finish: 'self', days: 14 }
  const t = (await api.addTraining(admin, input)).id
  assert.equal((await api.addTraining(admin, input)).id, t)
  assert.equal((await rows('select count(*)::int as n from learn_trainings where institution_id = $1', [c.id]))[0]!.n, 1)
  await assert.rejects(api.addTraining(c.actor('admin'), { ...input, link: 'http://a.example/' }), field('link'))
  await assert.rejects(api.addTraining(c.actor('admin'), { ...input, link: 'https://me@a.example/' }), field('link'))

  const change = async (revision: number, over: Record<string, unknown>) => {
    const [now] = await rows('select finish, days from learn_trainings where space_id = $1', [t])
    return api.changeTraining(c.actor('admin'), { trainingId: t, revision, wasFinish: now!.finish, wasDays: now!.days, ...input, ...over })
  }
  const version = async () => (await rows('select revision from learn_trainings where space_id = $1', [t]))[0]!.revision
  await change(1, { days: 20 })
  assert.equal(await version(), 1)
  await change(1, { title: 'Fire and smoke' })
  assert.equal(await version(), 2)
  await assert.rejects(change(1, { body: 'Stale' }), code('changed_since'))
  await change(2, { body: 'Two', title: 'Fire' })
  assert.equal(await version(), 3)
  const [last] = await rows(`select detail from audit_log where institution_id = $1 and action = 'learning.training_changed' order by at desc limit 1`, [c.id])
  const detail = last!.detail as { before: Record<string, unknown>; after: Record<string, unknown> }
  assert.deepEqual([detail.before.title, detail.before.text, detail.after.title, detail.after.text, detail.after.version], ['Fire and smoke', 'One', 'Fire', 'Two', 3])

  await assign(c, t, 'department:transport')
  const [first] = await enrolments(c, t)
  await rows(`update learn_enrolments set completed_on = public.campusos_today(), source = 'recorded', completed_revision = 1 where id = $1`, [first!.id])
  await api.closeTraining(c.actor('admin'), { trainingId: t, reason: 'replaced by a course' })
  assert.deepEqual((await enrolments(c, t)).map((r) => r.cancel_reason).sort(), [null, 'replaced by a course'])
  await assert.rejects(assign(c, t, 'all'), code('training_closed'))
  await assert.rejects(change(3, {}), code('training_closed'))
  await assert.rejects(assign(c, '00000000-0000-4000-8000-000000000000', 'all'), code('no_such_training'))
})

test('a group with nobody in it, and a due day too far ahead, are refused', async () => {
  const c = await company()
  const t = await fire(c)
  await assert.rejects(assign(c, t, 'department:nowhere'), code('no_such_group'))
  await assert.rejects(assign(c, t, 'all', { dueOn: await today(c, 367) }), field('dueOn'))
  await assign(c, t, 'all', { dueOn: await today(c, 366) })
})
