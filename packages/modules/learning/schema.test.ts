import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { classroom, cleanup, ownerClient } from './fixtures.test'

after(cleanup)

const TABLES = ['learn_spaces', 'learn_posts', 'learn_ticks', 'learn_alerts', 'learn_idempotency_keys']
type Err = { cause?: { code?: string; constraint?: string }; code?: string; constraint?: string }
const constraint = (name: string) => (e: Err) => (e.cause?.constraint ?? e.constraint) === name
const sqlCode = (code: string) => (e: Err) => (e.cause?.code ?? e.code) === code

/** Run SQL as the application role inside a tenant, the way every module does. */
async function asApp(institutionId: string, text: string): Promise<Record<string, unknown>[]> {
  const { withTenant } = await import('@campusos/db')
  const { sql } = await import('drizzle-orm')
  return withTenant(institutionId, async (tx) => (await tx.execute(sql.raw(text))).rows as Record<string, unknown>[])
}

type Room = Awaited<ReturnType<typeof classroom>>
type Owner = Awaited<ReturnType<typeof ownerClient>>

async function space(owner: Owner, r: Room) {
  return (await owner.query(`insert into learn_spaces (institution_id, kind, offering_id, created_by) values ($1, 'class', $2, $3) returning id`, [r.id, r.offering, r.people.teacher.id])).rows[0]!.id as string
}

async function post(owner: Owner, r: Room, spaceId: string, daysAgo = 0, kind: 'homework' | 'diary' = 'homework') {
  return (await owner.query(`insert into learn_posts (institution_id, space_id, kind, title, for_date, due_at, time_zone, created_by)
    values ($1, $2, $3, 'Sums', current_date - $4::int, ${kind === 'homework' ? `now() + interval '1 day'` : 'null'}, 'UTC', $5) returning id`, [r.id, spaceId, kind, daysAgo, r.people.teacher.id])).rows[0]!.id as string
}

async function tick(owner: Owner, r: Room, postId: string) {
  await owner.query(`insert into learn_ticks (institution_id, post_id, student_id, state, marked_by) values ($1, $2, $3, 'done', $4)`, [r.id, postId, r.people.student.id, r.people.teacher.id])
}

/** A class with one homework, one tick, one alert and one idempotency key. */
async function seed() {
  const r = await classroom()
  const owner = await ownerClient()
  try {
    const spaceId = await space(owner, r)
    const postId = await post(owner, r, spaceId)
    await tick(owner, r, postId)
    await owner.query('insert into learn_alerts (institution_id, student_id, alerted_at) values ($1, $2, now())', [r.id, r.people.student.id])
    await owner.query("insert into learn_idempotency_keys (institution_id, actor_id, operation, key, request_hash) values ($1, $2, 'post', 'key-00000001', 'x')", [r.id, r.people.teacher.id])
    return { r, owner, spaceId, postId }
  } catch (e) {
    await owner.end()
    throw e
  }
}

const count = async (owner: Owner, table: string, institutionId: string) =>
  Number((await owner.query(`select count(*)::int as n from ${table} where institution_id = $1`, [institutionId])).rows[0]!.n)

test('another institution sees no row', async () => {
  const a = await seed()
  const b = await classroom()
  try {
    for (const t of TABLES) {
      assert.equal(await count(a.owner, t, a.r.id), 1, `${t} has no row to hide`)
      assert.deepEqual(await asApp(b.id, `select 1 from ${t}`), [], `${t} leaked`)
    }
    await assert.rejects(asApp(b.id, `insert into learn_alerts (institution_id, student_id, alerted_at) values ('${a.r.id}', '${a.r.people.classmate.id}', now())`), sqlCode('42501'))
  } finally { await a.owner.end() }
})

test("a space cannot name another institution's class", async () => {
  const a = await classroom()
  const b = await classroom()
  await assert.rejects(asApp(b.id, `insert into learn_spaces (institution_id, kind, offering_id) values ('${b.id}', 'class', '${a.offering}')`), constraint('learn_space_tenant'))
  await assert.rejects(asApp(b.id, `insert into learn_spaces (institution_id, kind, section_id) values ('${b.id}', 'section', '${a.section}')`), constraint('learn_space_tenant'))
})

test('the application cannot delete a post or its space, the owner can', async () => {
  const s = await seed()
  try {
    await assert.rejects(asApp(s.r.id, `delete from learn_posts where id = '${s.postId}'`), constraint('learn_post_kept'))
    await assert.rejects(asApp(s.r.id, `delete from learn_spaces where id = '${s.spaceId}'`), constraint('learn_space_kept'))
    assert.equal(await count(s.owner, 'learn_posts', s.r.id), 1)
    assert.equal(await count(s.owner, 'learn_ticks', s.r.id), 1)
    await s.owner.query('delete from institutions where id = $1', [s.r.id])
    for (const t of TABLES) assert.equal(await count(s.owner, t, s.r.id), 0, t)
  } finally { await s.owner.end() }
})

test('the due time only moves later', async () => {
  const s = await seed()
  try {
    await assert.rejects(asApp(s.r.id, `update learn_posts set due_at = due_at - interval '1 hour' where id = '${s.postId}'`), constraint('learn_post_due_later'))
    await asApp(s.r.id, `update learn_posts set due_at = due_at + interval '1 hour' where id = '${s.postId}'`)
    assert.equal((await s.owner.query('select revision from learn_posts where id = $1', [s.postId])).rows[0]!.revision, 2)
  } finally { await s.owner.end() }
})

test('the lesson day of a post cannot be changed', async () => {
  const s = await seed()
  try {
    await assert.rejects(asApp(s.r.id, `update learn_posts set for_date = for_date - 1 where id = '${s.postId}'`), constraint('learn_post_fixed'))
  } finally { await s.owner.end() }
})

test('a withdrawn post is final', async () => {
  const s = await seed()
  try {
    await asApp(s.r.id, `update learn_posts set withdrawn_at = now(), withdraw_reason = 'set by mistake', withdrawn_by = '${s.r.people.teacher.id}' where id = '${s.postId}'`)
    await assert.rejects(asApp(s.r.id, `update learn_posts set title = 'Other' where id = '${s.postId}'`), constraint('learn_post_withdrawn'))
    await assert.rejects(asApp(s.r.id, `update learn_ticks set state = 'excused' where post_id = '${s.postId}'`), constraint('learn_tick_target'))
  } finally { await s.owner.end() }
})

test('a diary has no due time and homework has one', async () => {
  const s = await seed()
  try {
    const insert = (kind: string, due: string) => asApp(s.r.id, `insert into learn_posts (institution_id, space_id, kind, title, for_date, due_at, time_zone)
      values ('${s.r.id}', '${s.spaceId}', '${kind}', 'x', current_date, ${due}, 'UTC')`)
    await assert.rejects(insert('diary', 'now()'), constraint('learn_posts_kind'))
    await assert.rejects(insert('homework', 'null'), constraint('learn_posts_kind'))
    // A tick cannot be moved to somebody the guard would have refused.
    await assert.rejects(asApp(s.r.id, `update learn_ticks set student_id = 'nobody' where post_id = '${s.postId}'`), constraint('learn_tick_target'))
  } finally { await s.owner.end() }
})

test('erasing a student removes ticks and alerts, erasing a teacher keeps homework, and an export names no student', async () => {
  const s = await seed()
  try {
    const { eraseSubject, exportSubject } = await import('@campusos/db')
    const teacher = await exportSubject(s.r.id, s.r.people.teacher.id)
    assert.deepEqual(Object.keys(teacher.records).filter((k) => k.startsWith('learn_ticks')), [], "the teacher's export holds ticks")
    assert.ok(!JSON.stringify(teacher).includes(s.r.people.student.id), "the teacher's export names a student")
    const student = await exportSubject(s.r.id, s.r.people.student.id)
    assert.equal((student.records['learn_ticks.student_id'] as unknown[]).length, 1)
    const by = { actorId: s.r.people.admin.id, reason: 'test erasure' }
    await eraseSubject(s.r.id, s.r.people.student.id, by)
    assert.equal(await count(s.owner, 'learn_ticks', s.r.id), 0)
    assert.equal(await count(s.owner, 'learn_alerts', s.r.id), 0)
    await eraseSubject(s.r.id, s.r.people.teacher.id, by)
    assert.equal(await count(s.owner, 'learn_posts', s.r.id), 1)
  } finally { await s.owner.end() }
})

test('the purge removes ticks of 401 days ago and keeps those of 399', async () => {
  const r = await classroom()
  const owner = await ownerClient()
  try {
    const spaceId = await space(owner, r)
    const old = await post(owner, r, spaceId, 401)
    const recent = await post(owner, r, spaceId, 399)
    await tick(owner, r, old)
    await tick(owner, r, recent)
    await owner.query('select dpdp_retention.purge_learning($1)', [r.id])
    const left = (await owner.query('select post_id from learn_ticks where institution_id = $1', [r.id])).rows
    assert.deepEqual(left, [{ post_id: recent }])
    assert.equal(await count(owner, 'learn_posts', r.id), 2, 'homework itself stays')
  } finally { await owner.end() }
})
