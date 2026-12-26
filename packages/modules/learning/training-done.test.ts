import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { cleanup, company } from './fixtures.test'
import { addPeople, rows, today, type Co } from './training-fixtures.test'
import * as api from './api'

after(cleanup)

const code = (want: string) => (e: { code?: string }) => e.code === want
const field = (name: string) => (e: { issues?: { path: unknown[] }[] }) => e.issues?.[0]?.path[0] === name
const page = (query = '') => api.registerPage(new Request(`http://x.example/m/learning/training/register${query}`), '')

async function fire(c: Co, over: Record<string, unknown> = {}, group = 'all') {
  const { id } = await api.addTraining(c.actor('admin'), { title: 'Fire safety', body: 'Walk to the yard', finish: 'self', days: 14, ...over })
  await api.assign(c.actor('admin'), { trainingId: id, group, dueOn: await today(c, 14) })
  return id
}
const entries = (trainingId: string) => rows(`select e.*, e.completed_on::text as day from learn_enrolments e where training_id = $1 order by person_name`, [trainingId])
const entry = async (trainingId: string, name: string) => (await entries(trainingId)).find((r) => r.person_name === name)! as Record<string, string> & { id: string }
const state = async (c: Co, trainingId: string, name: string) => (await api.register(c.actor('admin'), trainingId, undefined, page('?n=500'))).rows.find((r) => r.name === name)!.state

test('staff without a login can only be recorded', async () => {
  const c = await company()
  const t = await fire(c, { finish: 'recorded' })
  const cleaner = await entry(t, 'Cleaner')
  assert.equal(cleaner.user_id, null)
  const chef = await entry(t, 'Chef')
  await assert.rejects(api.finishTraining(c.actor('chef'), { enrolmentId: chef.id, revision: 1 }), code('recorded_only'))
  const day = await today(c, -1)
  const done = await api.recordTraining(c.actor('admin'), { trainingId: t, completedOn: day, note: 'held by Meera', rows: [{ enrolmentId: cleaner.id, done: 'true' }, { enrolmentId: chef.id }] })
  assert.equal(done.notice, 'Recorded for 1 person.')
  const after = await entry(t, 'Cleaner')
  assert.deepEqual([after.day, after.source, after.note, after.recorded_by, after.completed_revision], [day, 'recorded', 'held by Meera', c.people.admin!.id, 1])
  assert.equal((await entry(t, 'Chef')).day, null)
  for (const bad of [await today(c, 1), await today(c, -367)])
    await assert.rejects(api.recordTraining(c.actor('admin'), { trainingId: t, completedOn: bad, rows: [{ enrolmentId: chef.id, done: true }] }), field('completedOn'))
  await assert.rejects(api.recordTraining(c.actor('teacher'), { trainingId: t, completedOn: day, rows: [{ enrolmentId: chef.id, done: true }] }), code('forbidden'))
  await api.recordTraining(c.actor('admin'), { trainingId: t, completedOn: await today(c, -366), rows: [{ enrolmentId: chef.id, done: true }] })
})

test('a person sees and finishes only their own', async () => {
  const c = await company()
  const t = await fire(c)
  const chef = c.actor('chef')
  assert.deepEqual((await api.myTrainings(chef)).map((m) => [m.trainingId, m.state, m.title]), [[t, 'open', 'Fire safety']])
  const theirs = await entry(t, 'Porter')
  await assert.rejects(api.finishTraining(chef, { enrolmentId: theirs.id, revision: 1 }), code('no_such_training'))
  const mine = await entry(t, 'Chef')
  await api.finishTraining(chef, { enrolmentId: mine.id, revision: 1 })
  const after = await entry(t, 'Chef')
  assert.deepEqual([after.day, after.source, after.completed_revision], [await today(c), 'self', 1])
  await assert.rejects(api.finishTraining(chef, { enrolmentId: mine.id, revision: 1 }), code('not_open'))
  assert.equal((await api.trainingView(chef, t)).entry!.state, 'done')
  // Somebody with no entry, or only a cancelled one, gets no word of it.
  await rows(`update learn_enrolments set cancelled_at = now(), cancel_reason = 'not needed there' where id = $1`, [theirs.id])
  for (const who of ['porter', 'student']) {
    await assert.rejects(api.trainingView(c.actor(who), t), code('no_such_training'), who)
    await assert.rejects(api.openTrainingLink(c.actor(who), t), code('no_such_training'), who)
  }
  assert.deepEqual(await api.myTrainings(c.actor('porter')), [])
  const audited = await rows(`select detail::text as d, reason from audit_log where institution_id = $1 and action = 'learning.training_finished'`, [c.id])
  assert.ok(audited.length === 1 && !JSON.stringify(audited).includes('Chef'))
})

test('the link opens for somebody with an entry and for an administrator', async () => {
  const c = await company()
  const t = await fire(c, { link: 'https://a.example/course' })
  for (const who of ['chef', 'admin']) {
    const r = await api.openTrainingLink(c.actor(who), t)
    assert.deepEqual([r.status, r.headers.get('location')], [303, 'https://a.example/course'])
  }
  assert.equal((await api.trainingView(c.actor('chef'), t)).linkHost, 'a.example')
  const none = await fire(c)
  await assert.rejects(api.openTrainingLink(c.actor('chef'), none), code('no_such_training'))
})

test('somebody who left is "left", not overdue, and a corrected leaving date makes it open again', async () => {
  const c = await company()
  const t = await fire(c)
  // The due day is fixed for the application, so it is moved past the guard.
  await rows(`set session_replication_role = replica; update learn_enrolments set due_on = public.campusos_today() - 1 where training_id = '${t}'`)
  const before = await entries(t)
  assert.equal(await state(c, t, 'Cleaner'), 'overdue')
  await rows(`update hr_staff set left_on = public.campusos_today() - 1 where id = $1`, [c.staff.Cleaner])
  assert.equal(await state(c, t, 'Cleaner'), 'left')
  const counts = (await api.register(c.actor('admin'), t, undefined, page())).counts
  assert.deepEqual([counts.left, counts.overdue], [1, 12])
  await rows(`update hr_staff set left_on = public.campusos_today() + 5 where id = $1`, [c.staff.Cleaner])
  assert.equal(await state(c, t, 'Cleaner'), 'overdue')
  assert.deepEqual(await entries(t), before)
  // With `hr` off, what is known only by a staff record counts as open.
  await rows(`update institution_modules set enabled = false where institution_id = $1 and module_id = 'hr'`, [c.id])
  assert.equal(await state(c, t, 'Cleaner'), 'overdue')
  assert.equal(await state(c, t, 'Chef'), 'overdue')
})

test('one wrong row in the grid saves nothing', async () => {
  const c = await company()
  await addPeople(c, 40)
  const t = await fire(c)
  const all = (await entries(t)).filter((r) => String(r.person_name).startsWith('Zed')) as { id: string }[]
  assert.equal(all.length, 40)
  await rows(`update learn_enrolments set completed_on = public.campusos_today(), source = 'self', completed_revision = 1 where id = $1`, [all[39]!.id])
  const grid = all.map((r) => ({ enrolmentId: r.id, done: true }))
  await assert.rejects(api.recordTraining(c.actor('admin'), { trainingId: t, completedOn: await today(c), rows: grid }), code('not_open'))
  assert.equal((await entries(t)).filter((r) => r.day !== null).length, 1)
  const other = await fire(c)
  await assert.rejects(api.recordTraining(c.actor('admin'), { trainingId: other, completedOn: await today(c), rows: [grid[0]!] }), code('not_open'))
})

test('finishing an old version is refused', async () => {
  const c = await company()
  const t = await fire(c)
  const mine = await entry(t, 'Chef')
  await api.changeTraining(c.actor('admin'), { trainingId: t, revision: 1, title: 'Fire safety', body: 'New words', finish: 'self', days: 14, wasFinish: 'self', wasDays: 14 })
  await assert.rejects(api.finishTraining(c.actor('chef'), { enrolmentId: mine.id, revision: 1 }), code('changed_since'))
  await api.finishTraining(c.actor('chef'), { enrolmentId: mine.id, revision: 2 })
  assert.equal((await entry(t, 'Chef')).completed_revision, 2)
})

test('a record taken back stays in the register with its reason, and a new one can be assigned', async () => {
  const c = await company()
  const t = await fire(c)
  const mine = await entry(t, 'Chef')
  await api.finishTraining(c.actor('chef'), { enrolmentId: mine.id, revision: 1 })
  await assert.rejects(api.cancelEnrolments(c.actor('teacher'), { ids: [mine.id], reason: 'ticked the wrong person' }), code('forbidden'))
  const open = await entry(t, 'Porter')
  await api.cancelEnrolments(c.actor('admin'), { ids: [mine.id, open.id], reason: 'ticked the wrong person' })
  await assert.rejects(api.cancelEnrolments(c.actor('admin'), { ids: [mine.id], reason: 'ticked the wrong person' }), code('not_open'))
  const shown = (await api.register(c.actor('admin'), t, 'cancelled', page())).rows
  assert.deepEqual(shown.map((r) => [r.name, r.note, r.state]), [['Chef', 'ticked the wrong person', 'cancelled'], ['Porter', 'ticked the wrong person', 'cancelled']])
  await api.assignPeople(c.actor('admin'), { trainingId: t, ids: [`staff:${c.staff.Chef}`] })
  assert.equal((await entries(t)).filter((r) => r.person_name === 'Chef').length, 2)
})

test('a login linked after the assignment sees the training at once, and it is in their export after they finish', async () => {
  const { exportSubject } = await import('@campusos/db')
  const c = await company()
  const t = await fire(c)
  const [login] = await rows(`insert into users (id, institution_id, role, email, name) values (gen_random_uuid()::text, $1, 'faculty', 'late@' || $2 || '.test', 'Late') returning id`, [c.id, c.slug])
  const userId = login!.id as string
  await rows('update hr_staff set user_id = $1 where id = $2', [userId, c.staff.Cleaner])
  const actor = { id: userId, role: 'faculty' as const, institutionId: c.id, email: null }
  const [mine] = await api.myTrainings(actor)
  assert.equal(mine!.trainingId, t)
  await api.finishTraining(actor, { enrolmentId: mine!.enrolmentId, revision: 1 })
  assert.equal((await entry(t, 'Cleaner')).user_id, userId)
  assert.ok(JSON.stringify(await exportSubject(c.id, userId)).includes('Cleaner'))
})

test('the pages of the register give every row once', async () => {
  const c = await company()
  await addPeople(c, 1187)
  const t = await fire(c)
  const seen: string[] = []
  let after = ''
  for (let n = 0; n < 10; n++) {
    const got = await api.register(c.actor('admin'), t, undefined, page(`?n=500${after}`))
    assert.equal(got.total, 1200)
    assert.equal(got.counts.open, 1200)
    seen.push(...got.rows.map((r) => r.id))
    if (!got.next) break
    after = `&after=${got.next}`
  }
  assert.equal(seen.length, 1200)
  assert.equal(new Set(seen).size, 1200)
  const found = await api.register(c.actor('admin'), t, undefined, page('?q=clean'))
  assert.deepEqual(found.rows.map((r) => [r.name, r.department]), [['Cleaner', 'Kitchen']])
  assert.equal(found.counts.open, 1200)
  await assert.rejects(api.register(c.actor('teacher'), t, undefined, page()), code('forbidden'))
})
