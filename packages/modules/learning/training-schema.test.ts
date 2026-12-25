import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { classroom, cleanup, company, ownerClient } from './fixtures.test'

after(cleanup)

type Err = { cause?: { code?: string; constraint?: string }; code?: string; constraint?: string }
const constraint = (name: string) => (e: Err) => (e.cause?.constraint ?? e.constraint) === name
type Co = Awaited<ReturnType<typeof company>>

async function asApp(institutionId: string, text: string): Promise<Record<string, unknown>[]> {
  const { withTenant } = await import('@campusos/db')
  const { sql } = await import('drizzle-orm')
  return withTenant(institutionId, async (tx) => (await tx.execute(sql.raw(text))).rows as Record<string, unknown>[])
}

async function asOwner(text: string, values: unknown[] = []) {
  const owner = await ownerClient()
  try {
    return (await owner.query(text, values)).rows
  } finally {
    await owner.end()
  }
}

/** Rows written past the guards, to stand for old ones. */
async function seeded(text: string, values: unknown[]) {
  const owner = await ownerClient()
  try {
    await owner.query('set session_replication_role = replica')
    return (await owner.query(text, values)).rows
  } finally {
    await owner.end()
  }
}

async function training(c: Co, finish = 'self') {
  const space = (await asApp(c.id, `insert into learn_spaces (institution_id, kind, title) values ('${c.id}', 'training', 'Fire safety') returning id`))[0]!.id as string
  await asApp(c.id, `insert into learn_trainings (space_id, institution_id, body, finish, days) values ('${space}', '${c.id}', 'Read this', '${finish}', 14)`)
  return space
}

const q = (v: string | null) => (v === null ? 'null' : `'${v}'`)

async function enrol(c: Co, trainingId: string, staffId: string | null, userId: string | null, name = 'Somebody') {
  const rows = await asApp(c.id, `insert into learn_enrolments (institution_id, training_id, staff_id, user_id, person_name, due_on)
    values ('${c.id}', '${trainingId}', ${q(staffId)}, ${q(userId)}, '${name}', public.campusos_today() + 14) returning id`)
  return rows[0]!.id as string
}

const finish = (c: Co, id: string, offset = 0, extra = '') => asApp(c.id, `update learn_enrolments
  set completed_on = public.campusos_today() + ${offset}, source = 'self', completed_revision = 99${extra} where id = '${id}' returning completed_revision`)
const cancel = (c: Co, id: string) => asApp(c.id, `update learn_enrolments set cancelled_at = now(), cancel_reason = 'recorded by mistake' where id = '${id}'`)
const row = async (id: string) => (await asOwner(`select person_name, user_id, assigned_on::text, due_on::text, note, cancel_reason, completed_on::text from learn_enrolments where id = $1`, [id]))[0]!

test('a person needs one of the two ids, of this institution, and is no student', async () => {
  const c = await company()
  const other = await company()
  const t = await training(c)
  for (const [staff, user] of [
    [null, null], [null, c.people.student!.id], [null, other.people.chef!.id], [other.staff.Cleaner!, null],
    ['00000000-0000-4000-8000-000000000000', null], [c.staff.Chef!, c.people.porter!.id],
  ] as const) await assert.rejects(enrol(c, t, staff, user), constraint('learn_enrolment_person'), `${staff} ${user}`)
})

test('a training sits on a space of its own kind, never on a section', async () => {
  const c = await classroom()
  const [space] = await asApp(c.id, `insert into learn_spaces (institution_id, kind, section_id) values ('${c.id}', 'section', '${c.section}') returning id`)
  await assert.rejects(asApp(c.id, `insert into learn_trainings (space_id, institution_id, body, finish, days) values ('${space!.id}', '${c.id}', 'x', 'self', 14)`), constraint('learn_training_space'))
})

test('the database holds each limit on its own, whatever the code sends', async () => {
  const c = await company()
  const space = async () => (await asApp(c.id, `insert into learn_spaces (institution_id, kind, title) values ('${c.id}', 'training', 'Limits') returning id`))[0]!.id as string
  for (const [body, link, finish, days, name] of [
    ['x', 'http://example.org/', 'self', 14, 'learn_trainings_text'],
    ['x'.repeat(4001), null, 'self', 14, 'learn_trainings_text'],
    ['x', null, 'attended', 14, 'learn_trainings_finish'],
    ['x', null, 'self', 0, 'learn_trainings_days'],
    ['x', null, 'self', 366, 'learn_trainings_days'],
  ] as const) {
    const id = await space()
    await assert.rejects(asApp(c.id, `insert into learn_trainings (space_id, institution_id, body, link_url, finish, days) values ('${id}', '${c.id}', '${body}', ${link ? `'${link}'` : 'null'}, '${finish}', ${days})`), constraint(name), name)
  }
  const t = await training(c)
  for (const [kind, value] of [['role', 'x'], ['all', 'x'], ['department', '']]) {
    await assert.rejects(asApp(c.id, `insert into learn_training_groups (institution_id, training_id, kind, value) values ('${c.id}', '${t}', '${kind}', '${value}')`), constraint('learn_training_groups_kind'), `${kind} ${value}`)
  }
  await assert.rejects(enrol(c, t, c.staff.Cleaner!, null, ' '), constraint('learn_enrolments_text'))
  const id = await enrol(c, t, c.staff.Cleaner!, null)
  const set = (change: string) => asApp(c.id, `update learn_enrolments set ${change} where id = '${id}'`)
  const done = `completed_on = public.campusos_today(), source = 'recorded'`
  await assert.rejects(set(`${done}, note = '${'x'.repeat(301)}'`), constraint('learn_enrolments_text'))
  for (const change of [`source = 'self'`, `note = 'too early'`, 'completed_on = public.campusos_today()', `completed_on = public.campusos_today(), source = 'heard'`]) {
    await assert.rejects(set(change), constraint('learn_enrolments_done'), change)
  }
  for (const change of ['cancelled_at = now()', `cancel_reason = 'no time given'`, `cancelled_at = now(), cancel_reason = 'no'`]) {
    await assert.rejects(set(change), constraint('learn_enrolments_cancelled'), change)
  }
})

test('one open entry per person', async () => {
  const c = await company()
  const t = await training(c)
  const first = await enrol(c, t, c.staff.Cleaner!, null)
  await assert.rejects(enrol(c, t, c.staff.Cleaner!, null), constraint('learn_enrolments_open_staff'))
  await enrol(c, t, c.staff.Chef!, c.people.chef!.id)
  await assert.rejects(enrol(c, t, null, c.people.chef!.id), constraint('learn_enrolments_open_user'))
  await finish(c, first)
  await enrol(c, t, c.staff.Cleaner!, null)
})

test('finished is final', async () => {
  const c = await company()
  const t = await training(c)
  const id = await enrol(c, t, c.staff.Cleaner!, null)
  await assert.rejects(finish(c, id, 1), constraint('learn_enrolment_day'))
  await assert.rejects(finish(c, id, 2), constraint('learn_enrolment_day'))
  assert.equal((await finish(c, id))[0]!.completed_revision, 1)
  for (const set of [`completed_on = completed_on - 1`, `note = 'changed'`, `source = 'recorded'`])
    await assert.rejects(asApp(c.id, `update learn_enrolments set ${set} where id = '${id}'`), constraint('learn_enrolment_final'), set)
  for (const set of [`person_name = 'Another'`, `due_on = due_on + 1`])
    await assert.rejects(asApp(c.id, `update learn_enrolments set ${set} where id = '${id}'`), constraint('learn_enrolment_fixed'), set)
  await cancel(c, id)
  await assert.rejects(asApp(c.id, `update learn_enrolments set cancel_reason = 'another reason' where id = '${id}'`), constraint('learn_enrolment_final'))
})

test('the application cannot delete a record', async () => {
  const c = await company()
  const t = await training(c)
  const id = await enrol(c, t, c.staff.Cleaner!, null)
  await assert.rejects(asApp(c.id, `delete from learn_enrolments where id = '${id}'`), constraint('learn_enrolment_kept'))
  await assert.rejects(asApp(c.id, `delete from learn_trainings where space_id = '${t}'`), constraint('learn_training_kept'))
})

test('a closed training takes nobody; the version rises with text and link and never falls', async () => {
  const c = await company()
  const t = await training(c)
  const version = async (set: string) => (await asApp(c.id, `update learn_trainings set ${set} where space_id = '${t}' returning revision`))[0]!.revision
  assert.equal(await version(`days = 20`), 1)
  assert.equal(await version(`body = 'New text'`), 2)
  assert.equal(await version(`revision = 0`), 2)
  assert.equal(await version(`link_url = 'https://a.example/x'`), 3)
  assert.equal(await version(`revision = 99`), 4)
  await version(`closed_at = now()`)
  await assert.rejects(enrol(c, t, c.staff.Cleaner!, null), constraint('learn_enrolment_closed'))
  await assert.rejects(version(`days = 30`), constraint('learn_training_fixed'))
})

test('a login can be added later, only the one of that staff record, and never exchanged', async () => {
  const c = await company()
  const t = await training(c)
  const id = await enrol(c, t, c.staff.Cleaner!, null, 'Cleaner')
  const set = (user: string | null) => asApp(c.id, `update learn_enrolments set user_id = ${q(user)} where id = '${id}'`)
  await assert.rejects(set(c.people.teacher!.id), constraint('learn_enrolment_person'))
  const [fresh] = await asOwner(`insert into users (id, institution_id, role, email, name)
    values (gen_random_uuid()::text, $1, 'faculty', 'fresh@' || $2 || '.test', 'Fresh') returning id`, [c.id, c.slug])
  const userId = fresh!.id as string
  await asOwner(`update hr_staff set user_id = $1 where id = $2`, [userId, c.staff.Cleaner])
  await set(userId)
  await assert.rejects(set(c.people.teacher!.id), (e: Err) => ['learn_enrolment_fixed', 'learn_enrolment_person'].includes((e.cause?.constraint ?? e.constraint)!))
  await assert.rejects(set(null), constraint('learn_enrolment_fixed'))
  await asOwner(`delete from users where id = $1`, [userId])
  assert.deepEqual([(await row(id)).user_id, (await row(id)).person_name], [null, 'Cleaner'])
})

test('erasure keeps the record and blanks the note', async () => {
  const { eraseSubject } = await import('@campusos/db')
  const c = await company()
  const t = await training(c)
  const other = await training(c)
  const teacher = c.people.teacher!.id
  const done = await enrol(c, t, null, teacher, 'Teacher')
  await finish(c, done, 0, `, note = 'held by Meera'`)
  const open = await enrol(c, other, null, teacher, 'Teacher')
  const employed = await enrol(c, t, c.staff.Chef!, c.people.chef!.id, 'Chef')
  const before = await row(done)
  for (const who of [teacher, c.people.chef!.id]) await eraseSubject(c.id, who, { actorId: c.people.admin!.id, reason: 'test erasure' })
  const erased = await row(done)
  assert.deepEqual([erased.person_name, erased.assigned_on, erased.due_on, erased.completed_on, erased.note],
    [before.person_name, before.assigned_on, before.due_on, before.completed_on, '[erased]'])
  assert.equal((await row(open)).cancel_reason, 'account erased')
  assert.equal((await row(employed)).cancel_reason, null)
})

test('the clean-up deletes only cancelled, never finished entries of closed trainings', async () => {
  const c = await company()
  const closed = await training(c)
  const open = await training(c)
  for (const t of [closed, open]) {
    for (const [who, days, finished] of [['Cleaner', 401, false], ['Washer', 399, false], ['Baker', 3000, true]] as const) {
      await seeded(`insert into learn_enrolments (institution_id, training_id, staff_id, person_name, due_on, completed_on, source, completed_revision, cancelled_at, cancel_reason)
        values ($1, $2, $3, 'X', current_date, $4::date, $5, $6, now() - make_interval(days => $7), 'recorded by mistake')`,
        [c.id, t, c.staff[who], finished ? '2018-01-01' : null, finished ? 'self' : null, finished ? 1 : null, days])
    }
  }
  await asApp(c.id, `update learn_trainings set closed_at = now() where space_id = '${closed}'`)
  const [r] = await asOwner('select dpdp_retention.purge_learning_training($1) as n', [c.id])
  assert.deepEqual(r!.n, { learn_enrolments: 1 })
  const [left] = await asOwner(`select count(*) filter (where training_id = $1)::int as closed, count(*) filter (where training_id = $2)::int as open from learn_enrolments`, [closed, open])
  assert.deepEqual(left, { closed: 2, open: 3 })
})

test("the person's export holds their training; the administrator's holds nobody else's", async () => {
  const { exportSubject } = await import('@campusos/db')
  const c = await company()
  const t = await training(c)
  await enrol(c, t, c.staff.Chef!, c.people.chef!.id, 'Zanzibar Chef')
  assert.ok(JSON.stringify(await exportSubject(c.id, c.people.chef!.id)).includes('Zanzibar Chef'))
  assert.ok(!JSON.stringify(await exportSubject(c.id, c.people.admin!.id)).includes('Zanzibar Chef'))
})

test('without the hr tables a login can still be enrolled', async () => {
  const c = await company()
  const t = await training(c)
  const owner = await ownerClient()
  try {
    await owner.query('begin')
    await owner.query('alter table hr_staff rename to hr_staff_away')
    await owner.query(`insert into learn_enrolments (institution_id, training_id, user_id, person_name, due_on) values ($1, $2, $3, 'T', current_date)`, [c.id, t, c.people.teacher!.id])
    await assert.rejects(owner.query(`insert into learn_enrolments (institution_id, training_id, staff_id, person_name, due_on) values ($1, $2, $3, 'T', current_date)`,
      [c.id, t, c.staff.Cleaner]), constraint('learn_enrolment_person'))
  } finally {
    await owner.query('rollback')
    await owner.end()
  }
})

test('another institution sees nothing, and deleting an institution works', async () => {
  const c = await company()
  const other = await company()
  const t = await training(c)
  await asApp(c.id, `insert into learn_training_groups (institution_id, training_id, kind) values ('${c.id}', '${t}', 'all')`)
  await enrol(c, t, c.staff.Cleaner!, null)
  for (const table of ['learn_trainings', 'learn_training_groups', 'learn_enrolments']) {
    assert.equal((await asApp(c.id, `select * from ${table}`)).length, 1, table)
    assert.equal((await asApp(other.id, `select * from ${table}`)).length, 0, table)
  }
  const { authDb, institutions } = await import('@campusos/db')
  const { eq } = await import('drizzle-orm')
  await authDb.delete(institutions).where(eq(institutions.id, c.id))
  assert.equal((await asOwner('select count(*)::int as n from learn_enrolments where institution_id = $1', [c.id]))[0]!.n, 0)
})
