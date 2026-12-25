import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { classroom, cleanup, ownerClient } from './fixtures.test'

after(cleanup)

type Err = { cause?: { code?: string; constraint?: string }; code?: string; constraint?: string }
const constraint = (name: string) => (e: Err) => (e.cause?.constraint ?? e.constraint) === name

async function asApp(institutionId: string, text: string): Promise<Record<string, unknown>[]> {
  const { withTenant } = await import('@campusos/db')
  const { sql } = await import('drizzle-orm')
  return withTenant(institutionId, async (tx) => (await tx.execute(sql.raw(text))).rows as Record<string, unknown>[])
}

type Room = Awaited<ReturnType<typeof classroom>>
type Owner = Awaited<ReturnType<typeof ownerClient>>
type Homework = { daysAgo?: number; accepts?: string; due?: string; cutoff?: string }

async function homework(owner: Owner, r: Room, { daysAgo = 0, accepts = 'text', due = `now() + interval '1 day'`, cutoff = 'null' }: Homework = {}) {
  await owner.query(`insert into learn_spaces (institution_id, kind, offering_id) values ($1, 'class', $2) on conflict do nothing`, [r.id, r.offering])
  return (await owner.query(`insert into learn_posts (institution_id, space_id, kind, title, for_date, due_at, time_zone, created_by, accepts, cutoff_at)
    select $1, id, 'homework', 'Sums', current_date - $2::int, ${due}, 'UTC', $3, $4, ${cutoff} from learn_spaces where offering_id = $5 returning id`,
    [r.id, daysAgo, r.people.teacher.id, accepts, r.offering])).rows[0]!.id as string
}

async function seed(over: Homework = {}) {
  const r = await classroom()
  const owner = await ownerClient()
  try {
    return { r, owner, postId: await homework(owner, r, over) }
  } catch (e) {
    await owner.end()
    throw e
  }
}

const insert = (r: Room, postId: string, attempt = 1, student = r.people.student.id) =>
  asApp(r.id, `insert into learn_submissions (institution_id, post_id, student_id, attempt, body) values ('${r.id}', '${postId}', '${student}', ${attempt}, 'My answer') returning id, late, handed_in_at`)
const extend = (owner: Owner, r: Room, postId: string, due: string) =>
  owner.query(`insert into learn_extensions (institution_id, post_id, student_id, due_at, reason, granted_by) values ($1, $2, $3, ${due}, 'was in hospital', $4)`,
    [r.id, postId, r.people.student.id, r.people.teacher.id])
const giveBack = (r: Room, postId: string, again = false) =>
  asApp(r.id, `update learn_submissions set returned_at = now(), returned_by = '${r.people.teacher.id}', feedback = 'Show your working', again = ${again} where post_id = '${postId}'`)
const count = async (owner: Owner, table: string, institutionId: string) =>
  Number((await owner.query(`select count(*)::int as n from ${table} where institution_id = $1`, [institutionId])).rows[0]!.n)

test('a hand-in is late from the full minute after the due time, not within it (NEW-2232)', async () => {
  // The due time on a page shows no seconds; wait out the last of a minute so it cannot turn while inserting.
  const seconds = new Date().getSeconds()
  if (seconds > 56) await new Promise((resolve) => setTimeout(resolve, (61 - seconds) * 1000))
  const late = await seed({ due: `date_trunc('minute', now()) - interval '1 minute'` })
  const early = await seed({ due: `date_trunc('minute', now())` })
  try {
    assert.equal((await insert(late.r, late.postId))[0]!.late, true)
    assert.equal((await insert(early.r, early.postId))[0]!.late, false)
  } finally { await late.owner.end(); await early.owner.end() }
})

test('after the cut-off nothing is taken; with an extension it is, and it is not late before the new time', async () => {
  const s = await seed({ due: `now() - interval '2 hours'`, cutoff: `now() - interval '1 hour'` })
  try {
    await assert.rejects(insert(s.r, s.postId), constraint('learn_submission_closed'))
    await extend(s.owner, s.r, s.postId, `now() + interval '1 hour'`)
    assert.equal((await insert(s.r, s.postId))[0]!.late, false)
    await assert.rejects(insert(s.r, s.postId, 1, s.r.people.classmate.id), constraint('learn_submission_closed'))
  } finally { await s.owner.end() }
})

test('the student cannot say it was on time', async () => {
  const s = await seed({ due: `now() - interval '1 hour'` })
  try {
    const [row] = await asApp(s.r.id, `insert into learn_submissions (institution_id, post_id, student_id, attempt, body, late, handed_in_at)
      values ('${s.r.id}', '${s.postId}', '${s.r.people.student.id}', 1, 'x', false, now() - interval '3 days') returning late, handed_in_at`)
    assert.equal(row!.late, true)
    assert.ok(Math.abs(Date.parse(row!.handed_in_at as string) - Date.now()) < 60_000)
  } finally { await s.owner.end() }
})

test('two first hand-ins at once leave one row', async () => {
  const { withTenant } = await import('@campusos/db')
  const { sql } = await import('drizzle-orm')
  const s = await seed()
  try {
    const text = `insert into learn_submissions (institution_id, post_id, student_id, attempt, body) values ('${s.r.id}', '${s.postId}', '${s.r.people.student.id}', 1, 'x')`
    let release!: () => void
    let held!: () => void
    const holding = new Promise<void>((resolve) => { held = resolve })
    const gate = new Promise<void>((resolve) => { release = resolve })
    const first = withTenant(s.r.id, async (tx) => { await tx.execute(sql.raw(text)); held(); await gate })
    await Promise.race([holding, first])
    const second = asApp(s.r.id, text).then(() => 'stored', (e: Err) => e.cause?.constraint ?? e.constraint)
    await new Promise((resolve) => setTimeout(resolve, 200))
    release()
    await first
    assert.equal(await second, 'learn_submissions_attempt')
    assert.equal(await count(s.owner, 'learn_submissions', s.r.id), 1)
  } finally { await s.owner.end() }
})

test('a returned hand-in is final; a second attempt needs "again"', async () => {
  const closed = await seed()
  const open = await seed()
  try {
    for (const [s, again] of [[closed, false], [open, true]] as const) {
      await insert(s.r, s.postId)
      await assert.rejects(insert(s.r, s.postId, 2), constraint('learn_submission_attempt'), 'not returned yet')
      await giveBack(s.r, s.postId, again)
      await assert.rejects(asApp(s.r.id, `update learn_submissions set body = 'changed' where post_id = '${s.postId}'`), constraint('learn_submission_returned'))
      await assert.rejects(asApp(s.r.id, `update learn_submissions set feedback = 'Other words' where post_id = '${s.postId}'`), constraint('learn_submission_returned'))
      await assert.rejects(asApp(s.r.id, `delete from learn_submissions where post_id = '${s.postId}'`), constraint('learn_submission_kept'))
    }
    await assert.rejects(insert(closed.r, closed.postId, 2), constraint('learn_submission_attempt'))
    await assert.rejects(insert(open.r, open.postId, 3), constraint('learn_submission_attempt'))
    await insert(open.r, open.postId, 2)
  } finally { await closed.owner.end(); await open.owner.end() }
})

test('nothing is handed in for homework that takes none, or that was withdrawn', async () => {
  const none = await seed({ accepts: 'none' })
  const gone = await seed()
  try {
    await assert.rejects(insert(none.r, none.postId), constraint('learn_submission_not_open'))
    await gone.owner.query(`update learn_posts set withdrawn_at = now(), withdraw_reason = 'set by mistake' where id = $1`, [gone.postId])
    await assert.rejects(insert(gone.r, gone.postId), constraint('learn_submission_not_open'))
    await assert.rejects(extend(gone.owner, { ...gone.r, people: { ...gone.r.people, student: { ...gone.r.people.student, id: 'nobody' } } }, gone.postId, `now() + interval '3 days'`), (e: Err) => ['learn_extension_student', 'learn_extensions_student_id_fkey'].includes(e.constraint ?? ''))
  } finally { await none.owner.end(); await gone.owner.end() }
})

test('erasure blanks the text and feedback of a returned hand-in and removes the extension', async () => {
  const { eraseSubject } = await import('@campusos/db')
  const s = await seed()
  try {
    await extend(s.owner, s.r, s.postId, `now() + interval '3 days'`)
    await insert(s.r, s.postId)
    await giveBack(s.r, s.postId)
    await eraseSubject(s.r.id, s.r.people.student.id, { actorId: s.r.people.admin.id, reason: 'test erasure' })
    const rows = (await s.owner.query('select body, feedback from learn_submissions where institution_id = $1', [s.r.id])).rows
    assert.deepEqual(rows, [{ body: '[erased]', feedback: '[erased]' }])
    assert.equal(await count(s.owner, 'learn_extensions', s.r.id), 0)
  } finally { await s.owner.end() }
})

test('another institution sees no hand-in and no extension', async () => {
  const s = await seed()
  const other = await classroom()
  try {
    await extend(s.owner, s.r, s.postId, `now() + interval '3 days'`)
    await insert(s.r, s.postId)
    for (const t of ['learn_submissions', 'learn_extensions']) {
      assert.equal(await count(s.owner, t, s.r.id), 1)
      assert.deepEqual(await asApp(other.id, `select 1 from ${t}`), [], t)
    }
  } finally { await s.owner.end() }
})

test("a teacher's export holds no pupil's work; the pupil's own holds text and feedback", async () => {
  const { exportSubject } = await import('@campusos/db')
  const s = await seed()
  try {
    await extend(s.owner, s.r, s.postId, `now() + interval '3 days'`)
    await insert(s.r, s.postId)
    await giveBack(s.r, s.postId)
    const teacher = JSON.stringify(await exportSubject(s.r.id, s.r.people.teacher.id))
    for (const secret of [s.r.people.student.id, 'My answer', 'Show your working', 'was in hospital']) assert.ok(!teacher.includes(secret), secret)
    const own = JSON.stringify(await exportSubject(s.r.id, s.r.people.student.id))
    assert.ok(own.includes('My answer') && own.includes('Show your working'), own)
    assert.ok(!own.includes('was in hospital'), "the reason is the teacher's note")
  } finally { await s.owner.end() }
})

test('the purge removes hand-ins and extensions of 401 days ago and keeps those of 399', async () => {
  const s = await seed({ daysAgo: 401 })
  try {
    const recent = await homework(s.owner, s.r, { daysAgo: 399 })
    for (const postId of [s.postId, recent]) {
      await extend(s.owner, s.r, postId, `now() + interval '3 days'`)
      await insert(s.r, postId)
    }
    await s.owner.query('select dpdp_retention.purge_learning($1)', [s.r.id])
    for (const t of ['learn_submissions', 'learn_extensions']) {
      assert.deepEqual((await s.owner.query(`select post_id from ${t} where institution_id = $1`, [s.r.id])).rows, [{ post_id: recent }], t)
    }
  } finally { await s.owner.end() }
})

test('the cut-off never moves earlier and none is added later', async () => {
  const s = await seed({ cutoff: `now() + interval '3 days'` })
  try {
    const none = await homework(s.owner, s.r)
    const set = (id: string, to: string) => asApp(s.r.id, `update learn_posts set cutoff_at = ${to} where id = '${id}'`)
    await assert.rejects(set(s.postId, `cutoff_at - interval '1 hour'`), constraint('learn_post_cutoff_later'))
    await assert.rejects(set(none, `now() + interval '5 days'`), constraint('learn_post_cutoff_later'))
    await set(s.postId, `cutoff_at + interval '1 hour'`)
    await set(s.postId, 'null')
    await assert.rejects(set(s.postId, `now() + interval '5 days'`), constraint('learn_post_cutoff_later'))
    await assert.rejects(asApp(s.r.id, `update learn_posts set for_date = for_date - 1 where id = '${s.postId}'`), constraint('learn_post_fixed'))
  } finally { await s.owner.end() }
})

const lateOf = async (owner: Owner, r: Room) => (await owner.query('select late from learn_submissions where institution_id = $1 order by attempt desc limit 1', [r.id])).rows[0]!.late
const set = (r: Room, postId: string, what: string) => asApp(r.id, `update learn_submissions set ${what} where post_id = '${postId}'`)

test('the late mark goes only from late to on time, and only when more time covers the hand-in (NEW-2232)', async () => {
  const s = await seed({ due: `now() - interval '1 hour'` })
  try {
    await insert(s.r, s.postId)
    const fixed = constraint('learn_submission_late')
    await assert.rejects(set(s.r, s.postId, 'late = false'), fixed, 'no extension')
    await extend(s.owner, s.r, s.postId, `now() - interval '30 minutes'`)
    await assert.rejects(set(s.r, s.postId, 'late = false'), fixed, 'an extension that ends before the hand-in')
    // With anything else changed it is a new hand-in, judged by the server, whatever was sent.
    await set(s.r, s.postId, `late = false, body = 'Other words'`)
    assert.equal(await lateOf(s.owner, s.r), true)
    await set(s.r, s.postId, `late = false, handed_in_at = now() - interval '2 days'`)
    assert.equal(await lateOf(s.owner, s.r), true)
    await s.owner.query(`update learn_extensions set due_at = now() + interval '1 hour' where post_id = $1`, [s.postId])
    const [before] = (await s.owner.query('select body, handed_in_at from learn_submissions where post_id = $1', [s.postId])).rows
    await set(s.r, s.postId, 'late = false')
    assert.equal(await lateOf(s.owner, s.r), false)
    assert.deepEqual((await s.owner.query('select body, handed_in_at from learn_submissions where post_id = $1', [s.postId])).rows[0], before, 'nothing else moved')
    await assert.rejects(set(s.r, s.postId, 'late = true'), fixed, 'never back to late')
    await assert.rejects(set(s.r, s.postId, `late = true, returned_at = now()`), constraint('learn_submission_returned'))
  } finally { await s.owner.end() }
})

test('a returned hand-in stays late also with more time (NEW-2232)', async () => {
  const s = await seed({ due: `now() - interval '1 hour'` })
  try {
    await insert(s.r, s.postId)
    await assert.rejects(set(s.r, s.postId, 'late = false, returned_at = now()'), constraint('learn_submission_returned'))
    await giveBack(s.r, s.postId)
    await extend(s.owner, s.r, s.postId, `now() + interval '1 hour'`)
    await assert.rejects(set(s.r, s.postId, 'late = false'), constraint('learn_submission_returned'))
    assert.equal(await lateOf(s.owner, s.r), true)
  } finally { await s.owner.end() }
})

test('nothing is returned about a pupil who has been erased (NEW-2231)', async () => {
  const { eraseSubject } = await import('@campusos/db')
  const s = await seed()
  try {
    await insert(s.r, s.postId)
    await eraseSubject(s.r.id, s.r.people.student.id, { actorId: s.r.people.admin.id, reason: 'test erasure' })
    await assert.rejects(giveBack(s.r, s.postId), constraint('learn_submission_erased'))
  } finally { await s.owner.end() }
})

test("the late mark also goes off when the class's own due time covers the hand-in, and never goes on (NEW-2262)", async () => {
  const s = await seed({ due: `now() - interval '1 hour'` })
  try {
    await insert(s.r, s.postId)
    const mark = (to: boolean) => asApp(s.r.id, `update learn_submissions set late = ${to} where post_id = '${s.postId}' returning late`)
    await assert.rejects(mark(false), constraint('learn_submission_late'))
    await s.owner.query(`update learn_posts set due_at = now() + interval '1 hour' where id = $1`, [s.postId])
    assert.equal((await mark(false))[0]!.late, false)
    await assert.rejects(mark(true), constraint('learn_submission_late'))
  } finally { await s.owner.end() }
})
