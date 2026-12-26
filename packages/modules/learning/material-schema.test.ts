import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { classroom, cleanup, college, ownerClient } from './fixtures.test'

/** P2-39 e1: units, pages, links and "I have read this", and what the database itself refuses. */

after(cleanup)

type Err = { cause?: { code?: string; constraint?: string }; code?: string; constraint?: string }
const constraint = (name: string) => (e: Err) => (e.cause?.constraint ?? e.constraint) === name
type Owner = Awaited<ReturnType<typeof ownerClient>>

async function asApp(institutionId: string, text: string): Promise<Record<string, unknown>[]> {
  const { withTenant } = await import('@campusos/db')
  const { sql } = await import('drizzle-orm')
  return withTenant(institutionId, async (tx) => (await tx.execute(sql.raw(text))).rows as Record<string, unknown>[])
}

async function seed() {
  const r = await classroom()
  const owner = await ownerClient()
  try {
    const space = (await owner.query(`insert into learn_spaces (institution_id, kind, offering_id) values ($1, 'class', $2) returning id`, [r.id, r.offering])).rows[0]!.id as string
    const unit = async () => (await owner.query(`insert into learn_units (institution_id, space_id, title, position) values ($1, $2, 'Week 1', 1) returning id`, [r.id, space])).rows[0]!.id as string
    return { r, owner, space, unit, u: await unit() }
  } catch (e) {
    // An open connection would keep the test run waiting for ever.
    await owner.end()
    throw e
  }
}

const item = async (owner: Owner, institutionId: string, unit: string, over: { kind?: string; body?: string; link?: string | null } = {}) =>
  (await owner.query(`insert into learn_items (institution_id, unit_id, kind, title, body, link_url, position) values ($1, $2, $3, 'Fractions', $4, $5, 1) returning id`,
    [institutionId, unit, over.kind ?? 'page', over.body ?? 'Read this', over.link ?? null])).rows[0]!.id as string
const confirm = (owner: Owner, institutionId: string, itemId: string, userId: string) =>
  owner.query(`insert into learn_reads (institution_id, item_id, user_id, revision, read_at) values ($1, $2, $3, 99, '2000-01-01') returning revision, read_at`, [institutionId, itemId, userId])

test('a page has text and no link, a link has an https address', async () => {
  const s = await seed()
  try {
    for (const bad of [{ body: ' ' }, { link: 'https://a.example/x' }, { kind: 'link', body: '' }, { kind: 'link', body: '', link: 'http://a.example/x' }]) {
      await assert.rejects(item(s.owner, s.r.id, s.u, bad), constraint('learn_items_shape'), JSON.stringify(bad))
    }
    await item(s.owner, s.r.id, s.u)
    await item(s.owner, s.r.id, s.u, { kind: 'link', body: '', link: 'https://a.example/x' })
  } finally {
    await s.owner.end()
  }
})

test('a change of text raises the version, a change of order does not', async () => {
  const s = await seed()
  try {
    const id = await item(s.owner, s.r.id, s.u)
    const version = async () => (await s.owner.query('select revision from learn_items where id = $1', [id])).rows[0]!.revision
    assert.equal(await version(), 1)
    await asApp(s.r.id, `update learn_items set body = 'Read that', revision = 9 where id = '${id}'`)
    assert.equal(await version(), 2)
    await asApp(s.r.id, `update learn_items set position = 5 where id = '${id}'`)
    assert.equal(await version(), 2)
  } finally {
    await s.owner.end()
  }
})

test('removed is final and nothing is deleted by the application', async () => {
  const s = await seed()
  try {
    const id = await item(s.owner, s.r.id, s.u)
    await assert.rejects(asApp(s.r.id, `delete from learn_items where id = '${id}'`), constraint('learn_item_kept'))
    await assert.rejects(asApp(s.r.id, `delete from learn_units where id = '${s.u}'`), constraint('learn_unit_kept'))
    await asApp(s.r.id, `update learn_items set removed_at = now() where id = '${id}'`)
    await assert.rejects(asApp(s.r.id, `update learn_items set removed_at = null where id = '${id}'`), constraint('learn_item_fixed'))
    await asApp(s.r.id, `update learn_units set removed_at = now() where id = '${s.u}'`)
    await assert.rejects(asApp(s.r.id, `update learn_units set title = 'Back' where id = '${s.u}'`), constraint('learn_unit_fixed'))
    await assert.rejects(item(s.owner, s.r.id, s.u), constraint('learn_item_unit'))
  } finally {
    await s.owner.end()
  }
})

test('the confirmation takes the version and the time from the database', async () => {
  const s = await seed()
  try {
    const id = await item(s.owner, s.r.id, s.u)
    const [row] = (await confirm(s.owner, s.r.id, id, s.r.people.student.id)).rows
    assert.equal(row!.revision, 1)
    assert.ok(Date.now() - new Date(row!.read_at as string).getTime() < 60_000)
  } finally {
    await s.owner.end()
  }
})

test('only a current student confirms live material', async () => {
  const s = await seed()
  try {
    const live = await item(s.owner, s.r.id, s.u)
    const gone = await item(s.owner, s.r.id, s.u)
    await s.owner.query('update learn_items set removed_at = now() where id = $1', [gone])
    const other = await s.unit()
    const inGone = await item(s.owner, s.r.id, other)
    await s.owner.query('update learn_units set removed_at = now() where id = $1', [other])
    await s.owner.query('update users set erased_at = now() where id = $1', [s.r.people.classmate.id])
    const elsewhere = await college()
    for (const [itemId, user] of [
      [live, s.r.people.teacher.id], [live, s.r.people.classmate.id], [gone, s.r.people.student.id],
      [inGone, s.r.people.student.id], [live, elsewhere.people.student.id],
    ] as const) await assert.rejects(confirm(s.owner, s.r.id, itemId, user), constraint('learn_read_target'))
  } finally {
    await s.owner.end()
  }
})

test('erasure deletes the confirmations of one student only; the clean-up those of 401 days', async () => {
  const s = await seed()
  try {
    const [a, b] = [await item(s.owner, s.r.id, s.u), await item(s.owner, s.r.id, s.u)]
    for (const who of [s.r.people.student.id, s.r.people.classmate.id]) for (const id of [a, b]) await confirm(s.owner, s.r.id, id, who)
    const count = async () => Number((await s.owner.query('select count(*)::int as n from learn_reads where institution_id = $1', [s.r.id])).rows[0]!.n)
    await s.owner.query('set session_replication_role = replica')
    await s.owner.query(`update learn_reads set read_at = now() - interval '401 days' where item_id = $1 and user_id = $2`, [a, s.r.people.classmate.id])
    await s.owner.query(`update learn_reads set read_at = now() - interval '399 days' where item_id = $1 and user_id = $2`, [b, s.r.people.classmate.id])
    await s.owner.query('set session_replication_role = origin')
    assert.deepEqual((await s.owner.query('select dpdp_retention.purge_learning_material($1) as r', [s.r.id])).rows[0]!.r, { learn_reads: 1, learn_items: 0 })
    assert.equal(await count(), 3)
    await s.owner.query('update users set erased_at = now() where id = $1', [s.r.people.student.id])
    assert.deepEqual((await s.owner.query('select dpdp_subject.erase_learning_material($1) as r', [s.r.people.student.id])).rows[0]!.r, { learn_reads: 2 })
    assert.equal(await count(), 1)
  } finally {
    await s.owner.end()
  }
})

test('another institution sees nothing', async () => {
  const s = await seed()
  try {
    await confirm(s.owner, s.r.id, await item(s.owner, s.r.id, s.u), s.r.people.student.id)
    const other = await classroom()
    for (const t of ['learn_units', 'learn_items', 'learn_reads']) {
      assert.equal((await asApp(s.r.id, `select count(*)::int as n from ${t}`))[0]!.n, 1, t)
      assert.equal((await asApp(other.id, `select count(*)::int as n from ${t}`))[0]!.n, 0, t)
    }
  } finally {
    await s.owner.end()
  }
})

test('deleting an institution works with removed material and a confirmation', async () => {
  const s = await seed()
  try {
    const id = await item(s.owner, s.r.id, s.u)
    await confirm(s.owner, s.r.id, id, s.r.people.student.id)
    await s.owner.query('update learn_units set removed_at = now() where id = $1', [s.u])
    await s.owner.query('delete from institutions where id = $1', [s.r.id])
    for (const t of ['learn_units', 'learn_items', 'learn_reads']) assert.equal((await s.owner.query(`select count(*)::int as n from ${t} where institution_id = $1`, [s.r.id])).rows[0]!.n, 0, t)
  } finally {
    await s.owner.end()
  }
})

test('pages and links removed 400 days ago lose their words, those of a removed unit too (NEW-2542)', async () => {
  const s = await seed()
  try {
    const link = { kind: 'link', body: 'Ask Asha', link: 'https://a.example/asha' }
    const old = await item(s.owner, s.r.id, s.u, { body: 'About Asha' })
    const oldLink = await item(s.owner, s.r.id, s.u, link)
    const fresh = await item(s.owner, s.r.id, s.u, { body: 'Removed lately' })
    const kept = await item(s.owner, s.r.id, s.u, { body: 'Still there' })
    const gone = await s.unit()
    const inGone = await item(s.owner, s.r.id, gone, link)
    await s.owner.query('set session_replication_role = replica')
    await s.owner.query(`update learn_items set removed_at = now() - interval '401 days' where id = any($1)`, [[old, oldLink]])
    await s.owner.query(`update learn_items set removed_at = now() - interval '399 days' where id = $1`, [fresh])
    await s.owner.query(`update learn_items set created_at = now() - interval '900 days' where id = $1`, [kept])
    await s.owner.query(`update learn_units set removed_at = now() - interval '401 days' where id = $1`, [gone])
    await s.owner.query('set session_replication_role = origin')
    const purge = async () => (await s.owner.query('select dpdp_retention.purge_learning_material($1) as r', [s.r.id])).rows[0]!.r
    assert.deepEqual(await purge(), { learn_reads: 0, learn_items: 3 })
    const left = async (id: string) => Object.values((await s.owner.query('select title, body, link_url from learn_items where id = $1', [id])).rows[0]!)
    for (const id of [old, oldLink, inGone]) assert.deepEqual(await left(id), ['Removed', '', null])
    assert.deepEqual(await left(fresh), ['Fractions', 'Removed lately', null])
    assert.deepEqual(await left(kept), ['Fractions', 'Still there', null])
    // Once is enough.
    assert.deepEqual(await purge(), { learn_reads: 0, learn_items: 0 })
    // Only the clean-up, and only to empty: the application cannot, and removed material takes no new words.
    await assert.rejects(asApp(s.r.id, `update learn_items set body = '', title = 'Removed' where id = '${fresh}'`), constraint('learn_item_fixed'))
    await assert.rejects(s.owner.query(`update learn_items set body = 'New words' where id = $1`, [old]), { constraint: 'learn_item_fixed' })
    // Live material still needs its words.
    await assert.rejects(asApp(s.r.id, `update learn_items set body = '' where id = '${kept}'`), constraint('learn_items_shape'))
  } finally {
    await s.owner.end()
  }
})
