import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { after, test } from 'node:test'
import { classroom, cleanup, college, ownerClient } from './fixtures.test'

/** P2-39 d2: which file belongs to what, how much space is given and how it is freed. */

after(cleanup)

type Err = { cause?: { code?: string; constraint?: string }; code?: string; constraint?: string }
const constraint = (name: string) => (e: Err) => (e.cause?.constraint ?? e.constraint) === name
type Room = Awaited<ReturnType<typeof classroom>>
type Owner = Awaited<ReturnType<typeof ownerClient>>

async function asApp(institutionId: string, text: string): Promise<Record<string, unknown>[]> {
  const { withTenant } = await import('@campusos/db')
  const { sql } = await import('drizzle-orm')
  return withTenant(institutionId, async (tx) => (await tx.execute(sql.raw(text))).rows as Record<string, unknown>[])
}

/** A class with two homework posts, and an owner connection. */
async function seed() {
  const r = await classroom()
  const owner = await ownerClient()
  const space = (await owner.query(`insert into learn_spaces (institution_id, kind, offering_id) values ($1, 'class', $2) returning id`, [r.id, r.offering])).rows[0]!.id as string
  const post = async () => (await owner.query(`insert into learn_posts (institution_id, space_id, kind, title, for_date, due_at, time_zone)
    values ($1, $2, 'homework', 'Sums', current_date, now() + interval '1 day', 'UTC') returning id`, [r.id, space])).rows[0]!.id as string
  return { r, owner, space, post, a: await post(), b: await post() }
}

let serial = 0
/** A stored document, written as the owner. Each has its own bytes. */
async function stored(owner: Owner, institutionId: string, uploaderId: string, scope = 'learning') {
  const body = Buffer.from(`%PDF-1.4 ${++serial}`)
  const sha = createHash('sha256').update(body).digest('hex')
  const id = (await owner.query(`insert into documents_files (institution_id, subject_user_id, kind, scope, title, media_type, body, sha256)
    values ($1, $2, 'attachment', $3, 'f.pdf', 'application/pdf', $4, $5) returning id`, [institutionId, uploaderId, scope, body, sha])).rows[0]!.id as string
  return { id, sha, size: body.length }
}
type Doc = Awaited<ReturnType<typeof stored>>
type Parent = { post?: string; submission?: string; item?: string; student?: string }

const row = async (owner: Owner, r: Room, doc: Doc, p: Parent, over: { sha?: string; size?: number } = {}) =>
  (await owner.query(`insert into learn_files (institution_id, post_id, submission_id, item_id, student_id, document_id, name, media_type, size_bytes, sha256)
    values ($1, $2, $3, $4, $5, $6, 'sheet.pdf', 'application/pdf', $7, $8) returning id`,
    [r.id, p.post ?? null, p.submission ?? null, p.item ?? null, p.student ?? null, doc.id, over.size ?? doc.size, over.sha ?? doc.sha])).rows[0]!.id as string

test('a file belongs to exactly one thing', async () => {
  const s = await seed()
  try {
    const doc = await stored(s.owner, s.r.id, s.r.people.teacher.id)
    const made = '00000000-0000-4000-8000-000000000001'
    await assert.rejects(row(s.owner, s.r, doc, {}), constraint('learn_files_parent'))
    // PostgreSQL reports the check whose name sorts first, so the "none yet" rule is lifted for this one look.
    await s.owner.query('begin')
    await s.owner.query('alter table learn_files drop constraint learn_files_no_items_yet')
    await assert.rejects(row(s.owner, s.r, doc, { post: s.a, item: made }), constraint('learn_files_parent'))
    await s.owner.query('rollback')
    const work = await stored(s.owner, s.r.id, s.r.people.student.id)
    await assert.rejects(row(s.owner, s.r, work, { submission: made, student: s.r.people.student.id }), constraint('learn_files_no_work_yet'))
    await assert.rejects(row(s.owner, s.r, doc, { item: made }), constraint('learn_files_no_items_yet'))
  } finally {
    await s.owner.end()
  }
})

test('one live file per post', async () => {
  const s = await seed()
  try {
    const first = await row(s.owner, s.r, await stored(s.owner, s.r.id, s.r.people.teacher.id), { post: s.a })
    const second = await stored(s.owner, s.r.id, s.r.people.teacher.id)
    await assert.rejects(row(s.owner, s.r, second, { post: s.a }), constraint('learn_files_one_per_post'))
    await asApp(s.r.id, `update learn_files set removed_at = now() where id = '${first}'`)
    await row(s.owner, s.r, second, { post: s.a })
  } finally {
    await s.owner.end()
  }
})

test('the row must match stored bytes', async () => {
  const s = await seed()
  try {
    const teacher = s.r.people.teacher.id
    const good = await stored(s.owner, s.r.id, teacher)
    const chat = await stored(s.owner, s.r.id, teacher, 'chat')
    const elsewhere = await college()
    const foreign = await stored(s.owner, elsewhere.id, elsewhere.people.teacher.id)
    const pupils = await stored(s.owner, s.r.id, s.r.people.student.id)
    for (const bad of [
      row(s.owner, s.r, good, { post: s.a }, { sha: 'a'.repeat(64) }),
      row(s.owner, s.r, good, { post: s.a }, { size: good.size + 1 }),
      row(s.owner, s.r, chat, { post: s.a }),
      row(s.owner, s.r, foreign, { post: s.a }),
      // What a whole class can open was never uploaded by a student.
      row(s.owner, s.r, pupils, { post: s.a }),
    ]) await assert.rejects(bad, constraint('learn_file_target'))
    await row(s.owner, s.r, good, { post: s.a })
  } finally {
    await s.owner.end()
  }
})

test('the application may only mark a file as removed', async () => {
  const s = await seed()
  try {
    const id = await row(s.owner, s.r, await stored(s.owner, s.r.id, s.r.people.teacher.id), { post: s.a })
    await assert.rejects(asApp(s.r.id, `update learn_files set name = 'other.pdf' where id = '${id}'`), constraint('learn_file_fixed'))
    await asApp(s.r.id, `update learn_files set removed_at = now() where id = '${id}'`)
    await assert.rejects(asApp(s.r.id, `update learn_files set removed_at = null where id = '${id}'`), constraint('learn_file_fixed'))
    await assert.rejects(asApp(s.r.id, `delete from learn_files where id = '${id}'`), constraint('learn_file_kept'))
  } finally {
    await s.owner.end()
  }
})

test('the clean-up frees removed and old files and keeps the rest', async () => {
  const s = await seed()
  try {
    const teacher = s.r.people.teacher.id
    const posts = [s.a, s.b, await s.post()]
    const ids: string[] = []
    for (const post of posts) ids.push(await row(s.owner, s.r, await stored(s.owner, s.r.id, teacher), { post }))
    await s.owner.query(`update learn_files set created_at = now() - interval '399 days' where id = $1`, [ids[0]])
    await s.owner.query(`update learn_files set created_at = now() - interval '401 days' where id = $1`, [ids[1]])
    await s.owner.query('update learn_files set removed_at = now() where id = $1', [ids[2]])
    const found = (await s.owner.query('select dpdp_retention.purge_learning_files($1) as r', [s.r.id])).rows[0]!.r
    assert.deepEqual(found, { learn_files: 2 })
    assert.deepEqual((await s.owner.query('select id from learn_files where institution_id = $1 and freed_at is not null order by id', [s.r.id])).rows.map((x) => x.id), [ids[1], ids[2]].sort())
    assert.equal((await s.owner.query(`select count(*)::int as n from documents_files where institution_id = $1`, [s.r.id])).rows[0]!.n, 1)
  } finally {
    await s.owner.end()
  }
})

test('no learning document is ever left without a row', async () => {
  const s = await seed()
  try {
    await stored(s.owner, s.r.id, s.r.people.teacher.id)
    await s.owner.query('select dpdp_retention.purge_learning_files($1)', [s.r.id])
    assert.equal((await s.owner.query(`select count(*)::int as n from documents_files d where d.institution_id = $1 and d.scope = 'learning'
      and not exists (select 1 from learn_files f where f.document_id = d.id)`, [s.r.id])).rows[0]!.n, 0)
    await assert.rejects(asApp(s.r.id, `select dpdp_retention.free_learning_files('${s.r.id}')`), (e: Err) => (e.cause?.code ?? e.code) === '42501')
  } finally {
    await s.owner.end()
  }
})

test('another institution sees nothing', async () => {
  const s = await seed()
  try {
    await row(s.owner, s.r, await stored(s.owner, s.r.id, s.r.people.teacher.id), { post: s.a })
    await s.owner.query('insert into learn_settings (institution_id, teacher_files, file_quota_mb) values ($1, true, 100)', [s.r.id])
    const other = await classroom()
    for (const t of ['learn_files', 'learn_settings']) {
      assert.equal((await asApp(s.r.id, `select count(*)::int as n from ${t}`))[0]!.n, 1)
      assert.equal((await asApp(other.id, `select count(*)::int as n from ${t}`))[0]!.n, 0)
    }
  } finally {
    await s.owner.end()
  }
})

test('deleting an institution works with a setting and a file', async () => {
  const s = await seed()
  try {
    await row(s.owner, s.r, await stored(s.owner, s.r.id, s.r.people.teacher.id), { post: s.a })
    await s.owner.query('insert into learn_settings (institution_id, file_quota_mb) values ($1, 100)', [s.r.id])
    await s.owner.query('delete from institutions where id = $1', [s.r.id])
    for (const t of ['learn_files', 'learn_settings', 'documents_files']) {
      assert.equal((await s.owner.query(`select count(*)::int as n from ${t} where institution_id = $1`, [s.r.id])).rows[0]!.n, 0, t)
    }
  } finally {
    await s.owner.end()
  }
})
