import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { cleanup, company, ownerClient } from './fixtures.test'
import { rows, today, type Co } from './training-fixtures.test'
import * as api from './api'

after(cleanup)

const code = (want: string) => (e: { code?: string }) => e.code === want

async function fire(c: Co, over: Record<string, unknown> = {}, group = 'all') {
  const { id } = await api.addTraining(c.actor('admin'), { title: 'Fire safety', body: 'Walk to the yard', finish: 'self', days: 14, ...over })
  await api.assign(c.actor('admin'), { trainingId: id, group, dueOn: await today(c, 14) })
  return id
}

test('the two manager pages stay quick with a few hundred people (NEW-2415)', async () => {
  const c = await company()
  await rows(`insert into hr_staff (institution_id, employee_code, name, designation, department, joined_on)
    select $1, 'Z' || g, 'Zed ' || lpad(g::text, 5, '0'), 'Helper', 'Kitchen', public.campusos_today() - 30 from generate_series(1, 300) g`, [c.id])
  let t = ''
  for (let i = 0; i < 5; i++) t = await fire(c)
  await rows('analyze hr_staff, users, learn_enrolments, learn_trainings')
  const began = Date.now()
  const list = await api.listTrainings(c.actor('admin'))
  const open = await api.openEntries(c.actor('admin'), t, 0)
  const took = Date.now() - began
  assert.deepEqual([list.length, list[0]!.people, open.total], [5, 313, 313])
  assert.ok(took < 6000, `${took} ms`)
})

test('a login without a name is never stored under its address, and can still be searched for by it (NEW-2416)', async () => {
  const c = await company()
  await rows(`update users set name = null where id = $1`, [c.people.teacher!.id])
  const t = await fire(c)
  const [kept] = await rows('select person_name from learn_enrolments where training_id = $1 and user_id = $2', [t, c.people.teacher!.id])
  assert.equal(kept!.person_name, 'Staff member without a name')
  const found = await api.searchPeople(c.actor('admin'), 'teacher@')
  assert.deepEqual(found.map((p) => p.name), [`teacher@${c.slug}.test`])
})

const link = (c: Co, name: string, userId: string | null) => rows('update hr_staff set user_id = $1 where id = $2', [userId, c.staff[name]])
const entryOf = async (c: Co, trainingId: string, name: string) =>
  (await rows('select id, user_id, note, cancel_reason, source, completed_on::text as day from learn_enrolments where training_id = $1 and staff_id = $2', [trainingId, c.staff[name]]))[0]! as Record<string, string>
const exportOf = async (c: Co, userId: string) => JSON.stringify(await (await import('@campusos/db')).exportSubject(c.id, userId))
const erase = async (c: Co, userId: string) => (await import('@campusos/db')).eraseSubject(c.id, userId, { actorId: c.people.admin!.id, reason: 'asked to be erased' })

/** A cleaner without a login: one training recorded with a note, another taken back with a reason. */
async function sensitive(c: Co) {
  const done = await fire(c, { finish: 'recorded' })
  const taken = await fire(c)
  await api.recordTraining(c.actor('admin'), { trainingId: done, completedOn: await today(c), note: 'had a bad back', rows: [{ enrolmentId: (await entryOf(c, done, 'Cleaner')).id, done: true }] })
  await api.cancelEnrolments(c.actor('admin'), { ids: [(await entryOf(c, taken, 'Cleaner')).id], reason: 'is ill, cancer' })
  return { done, taken }
}

test('a login linked later: the export holds the records and the erasure blanks them (NEW-2417)', async () => {
  const c = await company()
  const { done, taken } = await sensitive(c)
  const login = c.people.teacher!.id
  await link(c, 'Cleaner', login)
  const out = await exportOf(c, login)
  for (const text of ['had a bad back', 'is ill, cancer', (await entryOf(c, done, 'Cleaner')).id!, (await entryOf(c, taken, 'Cleaner')).id!]) assert.ok(out.includes(text), text)
  assert.equal(out.split('had a bad back').length, 2, 'once, not twice')
  const erased = await erase(c, login)
  assert.ok(Number(erased.redacted.learn_enrolments) >= 2)
  assert.ok(erased.retained['about.learning_about.learn_enrolments'])
  assert.deepEqual([(await entryOf(c, done, 'Cleaner')).note, (await entryOf(c, taken, 'Cleaner')).cancel_reason], ['[erased]', '[erased]'])
})

test('a login linked before the record is made is found too (NEW-2417)', async () => {
  const c = await company()
  const t = await fire(c, { finish: 'recorded' })
  const login = c.people.teacher!.id
  await link(c, 'Cleaner', login)
  await api.recordTraining(c.actor('admin'), { trainingId: t, completedOn: await today(c), note: 'had a bad back', rows: [{ enrolmentId: (await entryOf(c, t, 'Cleaner')).id, done: true }] })
  assert.ok((await exportOf(c, login)).includes('had a bad back'))
  await erase(c, login)
  assert.equal((await entryOf(c, t, 'Cleaner')).note, '[erased]')
})

test('a record moved to another login belongs to the new one only (NEW-2418)', async () => {
  const c = await company()
  const [a, b] = [c.actor('teacher'), c.actor('head')]
  await link(c, 'Cleaner', a.id)
  const t = await fire(c, {}, 'department:kitchen')
  const mine = await entryOf(c, t, 'Cleaner')
  assert.equal(mine.user_id, a.id)
  await link(c, 'Cleaner', null)
  await link(c, 'Cleaner', b.id)
  assert.deepEqual(await api.myTrainings(a), [])
  await assert.rejects(api.finishTraining(a, { enrolmentId: mine.id, revision: 1 }), code('no_such_training'))
  await assert.rejects(api.trainingView(a, t), code('no_such_training'))
  assert.deepEqual((await api.myTrainings(b)).map((m) => m.enrolmentId), [mine.id])
  assert.ok(!(await exportOf(c, a.id)).includes(mine.id!))
  assert.ok((await exportOf(c, b.id)).includes(mine.id!))
  // The old login is a person of its own again, and may get an entry of its own.
  await api.assignPeople(c.actor('admin'), { trainingId: t, ids: [`user:${a.id}`] })
  assert.equal((await api.myTrainings(a)).length, 1)
  await api.finishTraining(b, { enrolmentId: mine.id, revision: 1 })
  assert.equal((await entryOf(c, t, 'Cleaner')).user_id, b.id)
})

test('"Add new people" gives the old login of a moved record its own entry (NEW-2418)', async () => {
  const c = await company()
  const [a, b] = [c.actor('teacher'), c.actor('head')]
  await link(c, 'Cleaner', a.id)
  const t = await fire(c)
  await link(c, 'Cleaner', b.id)
  await api.addNewPeople(c.actor('admin'), { trainingId: t })
  assert.equal((await api.myTrainings(a)).length, 1)
  // B also keeps the entry from the time they had no staff record; what matters is that the record's entry is theirs.
  const id = (await entryOf(c, t, 'Cleaner')).id
  assert.ok((await api.myTrainings(b)).some((m) => m.enrolmentId === id))
  assert.ok(!(await api.myTrainings(a)).some((m) => m.enrolmentId === id))
})

test('a finished record follows its staff record, in the export and in the erasure (NEW-2418)', async () => {
  const c = await company()
  const [a, b] = [c.actor('teacher'), c.actor('head')]
  await link(c, 'Cleaner', a.id)
  const t = await fire(c, { finish: 'recorded' })
  const id = (await entryOf(c, t, 'Cleaner')).id!
  await api.recordTraining(c.actor('admin'), { trainingId: t, completedOn: await today(c), note: 'had a bad back', rows: [{ enrolmentId: id, done: true }] })
  await link(c, 'Cleaner', b.id)
  assert.ok(!(await exportOf(c, a.id)).includes('had a bad back'))
  assert.ok((await exportOf(c, b.id)).includes('had a bad back'))
  await erase(c, a.id)
  assert.equal((await entryOf(c, t, 'Cleaner')).note, 'had a bad back')
  await erase(c, b.id)
  assert.equal((await entryOf(c, t, 'Cleaner')).note, '[erased]')
})

test('one person with two open entries finishes both at once (NEW-2419)', async () => {
  const c = await company()
  const login = c.actor('teacher')
  const t = await fire(c)
  await link(c, 'Cleaner', login.id)
  const before = await api.myTrainings(login)
  assert.equal(before.length, 2)
  await api.finishTraining(login, { enrolmentId: before[0]!.enrolmentId, revision: 1 })
  assert.deepEqual((await api.myTrainings(login)).map((m) => m.state), ['done', 'done'])
  await assert.rejects(api.finishTraining(login, { enrolmentId: before[1]!.enrolmentId, revision: 1 }), code('not_open'))
})

/**
 * Runs `run` while another transaction has run `hold`; reports whether it had to wait for that transaction.
 * `then` is run by the holder before it commits.
 */
async function whileHeld<T>(hold: [string, unknown[]], run: () => Promise<T>, then?: [string, unknown[]]) {
  const holder = await ownerClient()
  try {
    await holder.query('begin')
    const pid = (await holder.query('select pg_backend_pid() as pid')).rows[0]!.pid
    await holder.query(...hold)
    let settled = false
    const result = run().then((value) => ({ value, error: undefined }), (error: { code?: string }) => ({ value: undefined, error }))
    void result.then(() => { settled = true })
    let waited = false
    for (let i = 0; i < 300 && !settled && !waited; i++) {
      waited = (await rows('select 1 from pg_stat_activity where $1::int = any(pg_blocking_pids(pid))', [pid])).length > 0
      if (!waited) await new Promise((r) => setTimeout(r, 10))
    }
    if (then) await holder.query(...then)
    await holder.query('commit')
    return { waited, ...(await result) }
  } finally {
    await holder.end()
  }
}
const training = (id: string): [string, unknown[]] => ['select 1 from learn_trainings where space_id = $1 for update', [id]]

test('recording and cancelling take the training first, as closing does, so they cannot deadlock (NEW-2420)', async () => {
  const c = await company()
  const t = await fire(c)
  const day = await today(c)
  const [a, b] = [(await entryOf(c, t, 'Cleaner')).id!, (await entryOf(c, t, 'Washer')).id!]
  const recorded = await whileHeld(training(t), async () => api.recordTraining(c.actor('admin'), { trainingId: t, completedOn: day, rows: [{ enrolmentId: a, done: true }] }))
  assert.deepEqual([recorded.waited, recorded.error], [true, undefined])
  const cancelled = await whileHeld(training(t), () => api.cancelEnrolments(c.actor('admin'), { ids: [b], reason: 'not needed there' }))
  assert.deepEqual([cancelled.waited, cancelled.error], [true, undefined])
})

test('an old form cannot undo how a training is finished or its days, and the log shows both (NEW-2421)', async () => {
  const c = await company()
  const t = await fire(c)
  const form = { trainingId: t, revision: 1, title: 'Fire safety', body: 'Walk to the yard', wasFinish: 'self', wasDays: 14 }
  await api.changeTraining(c.actor('admin'), { ...form, finish: 'recorded', days: 90 })
  await assert.rejects(api.changeTraining(c.actor('admin'), { ...form, finish: 'self', days: 14 }), code('changed_since'))
  const [kept] = await rows('select finish, days, revision from learn_trainings where space_id = $1', [t])
  assert.deepEqual(kept, { finish: 'recorded', days: 90, revision: 1 })
  const [log] = await rows(`select detail from audit_log where institution_id = $1 and action = 'learning.training_changed'`, [c.id])
  const d = log!.detail as { before: Record<string, unknown>; after: Record<string, unknown> }
  assert.deepEqual([d.before.finish, d.before.days, d.after.finish, d.after.days], ['self', 14, 'recorded', 90])
})

test('the name of an erased login without a record goes after 400 days, also in an open training (NEW-2423)', async () => {
  const c = await company()
  const t = await fire(c)
  await erase(c, c.people.teacher!.id)
  await api.cancelEnrolments(c.actor('admin'), { ids: [(await entryOf(c, t, 'Cleaner')).id!], reason: 'not needed there' })
  await rows(`set session_replication_role = replica; update learn_enrolments set cancelled_at = now() - interval '401 days' where training_id = '${t}' and cancelled_at is not null`)
  const [gone] = await rows('select dpdp_retention.purge_learning_training($1) as out', [c.id])
  assert.deepEqual(gone!.out, { learn_enrolments: 1 })
  assert.equal((await rows('select 1 from learn_enrolments where training_id = $1 and user_id = $2', [t, c.people.teacher!.id])).length, 0)
  assert.ok((await entryOf(c, t, 'Cleaner')).id, 'somebody taken off who is still staff keeps the row, so they are not added again')
})

// NEW-2424: rules that had no test.

const newText = (id: string): [string, unknown[]] => [`update learn_trainings set body = 'New words' where space_id = $1`, [id]]

test('finishing waits for a change of the text and is then refused (NEW-2424)', async () => {
  const c = await company()
  const t = await fire(c)
  const [mine] = await api.myTrainings(c.actor('chef'))
  const got = await whileHeld(newText(t), () => api.finishTraining(c.actor('chef'), { enrolmentId: mine!.enrolmentId, revision: 1 }))
  assert.deepEqual([got.waited, got.error?.code], [true, 'changed_since'])
})

test('finishing an entry that is being cancelled answers "not open", not a server error (NEW-2424)', async () => {
  const c = await company()
  await fire(c)
  const [mine] = await api.myTrainings(c.actor('chef'))
  const got = await whileHeld(
    [`update learn_enrolments set cancelled_at = now(), cancel_reason = 'not needed there' where id = $1`, [mine!.enrolmentId]],
    () => api.finishTraining(c.actor('chef'), { enrolmentId: mine!.enrolmentId, revision: 1 }),
  )
  assert.deepEqual([got.waited, got.error?.code], [true, 'not_open'])
})

test('changing waits for another change and is then refused (NEW-2424)', async () => {
  const c = await company()
  const t = await fire(c)
  const got = await whileHeld(newText(t), () => api.changeTraining(c.actor('admin'), { trainingId: t, revision: 1, wasFinish: 'self', wasDays: 14, title: 'Fire safety', body: 'Mine', finish: 'self', days: 14 }))
  assert.deepEqual([got.waited, got.error?.code], [true, 'changed_since'])
})

test('a staff record whose login is erased can still be assigned, without a login (NEW-2424)', async () => {
  const c = await company()
  await erase(c, c.people.chef!.id)
  const t = await fire(c, {}, 'department:kitchen')
  assert.equal((await entryOf(c, t, 'Chef')).user_id, null)
})

test('assigning again beside a second open entry of one login links neither over the other (NEW-2424)', async () => {
  const c = await company()
  const t = await fire(c)
  await link(c, 'Cleaner', c.people.teacher!.id)
  await api.assign(c.actor('admin'), { trainingId: t, group: 'all', dueOn: await today(c, 14) })
  assert.equal((await entryOf(c, t, 'Cleaner')).user_id, null)
})

test('an entry is overdue only from the day after it was due (NEW-2424)', async () => {
  const c = await company()
  const t = await fire(c)
  const stateWhenDue = async (offset: number) => {
    await rows(`set session_replication_role = replica; update learn_enrolments set due_on = public.campusos_today() + ${offset} where training_id = '${t}'`)
    return (await api.myTrainings(c.actor('chef')))[0]!.state
  }
  assert.deepEqual([await stateWhenDue(0), await stateWhenDue(-1)], ['open', 'overdue'])
})

test("the register's total follows its filter (NEW-2424)", async () => {
  const c = await company()
  const t = await fire(c)
  const [mine] = await api.myTrainings(c.actor('chef'))
  await api.finishTraining(c.actor('chef'), { enrolmentId: mine!.enrolmentId, revision: 1 })
  const page = api.registerPage(new Request('http://x.example/m/learning/training/register'), '')
  assert.equal((await api.register(c.actor('admin'), t, 'done', page)).total, 1)
})
