import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { sql } from 'drizzle-orm'
import { withTenant } from '@campusos/db'
import { academy, cleanup, college, ownerClient } from './fixtures.test'

const TABLES = ['meetings_settings', 'meetings', 'meetings_invites', 'meetings_opens']
const LINK = 'https://zoom.us/j/123456789?pwd=x'
let owner: Awaited<ReturnType<typeof ownerClient>>
before(async () => { owner = await ownerClient() })
after(async () => { await cleanup(); await owner.end() })

type College = Awaited<ReturnType<typeof college>>
/** A meeting written by the owner, starting `starts` from now and lasting an hour. */
async function meeting(c: College, host: number, o: { starts?: string; url?: string | null; status?: string; title?: string } = {}) {
  const r = await owner.query(`insert into meetings (institution_id, title, note, host_id, provider, url, starts_at, ends_at, status)
    values ($1, $2, 'a note', $3, 'zoom', $4, now() + $5::interval, now() + $5::interval + interval '1 hour', $6) returning id`,
    [c.id, o.title ?? 'Weekly', c.people[host]!.id, o.url === undefined ? LINK : o.url, o.starts ?? '1 day', o.status ?? 'scheduled'])
  return r.rows[0]!.id as string
}
const invite = (c: College, meetingId: string, who: { kind: string; user?: number; student?: number }) =>
  owner.query(`insert into meetings_invites (institution_id, meeting_id, kind, user_id, student_id, added_by) values ($1, $2, $3, $4, $5, $6)`,
    [c.id, meetingId, who.kind, who.user === undefined ? null : c.people[who.user]!.id, who.student === undefined ? null : c.people[who.student]!.id, c.people[0]!.id])
const open = (c: College, meetingId: string, user: number, age = '0 days') =>
  owner.query(`insert into meetings_opens (institution_id, meeting_id, user_id, last_at) values ($1, $2, $3, now() - $4::interval)`, [c.id, meetingId, c.people[user]!.id, age])
const row = async (id: string) => (await owner.query(`select title, note, url, status from meetings where id = $1`, [id])).rows[0]
const count = async (table: string, institution: string) => (await owner.query(`select count(*)::int as n from ${table} where institution_id = $1`, [institution])).rows[0]!.n as number
/** The database error code under Drizzle's wrapper. */
const code = (expected: string) => (e: unknown) => ((e as { cause?: { code?: string } }).cause ?? (e as { code?: string })).code === expected

test('meetings tables are tenant isolated', async () => {
  const a = await college(), b = await college()
  for (const c of [a, b]) {
    await owner.query(`insert into meetings_settings (institution_id, time_zone) values ($1, 'UTC')`, [c.id])
    const id = await meeting(c, 1)
    await invite(c, id, { kind: 'user', user: 2 })
    await open(c, id, 2)
  }
  for (const table of TABLES) {
    const seen = await withTenant(a.id, async (tx) => (await tx.execute(sql.raw(`select institution_id from ${table}`))).rows as { institution_id: string }[])
    assert.deepEqual([...new Set(seen.map((r) => r.institution_id))], [a.id], table)
  }
  await assert.rejects(withTenant(a.id, (tx) => tx.execute(sql`insert into meetings_settings (institution_id, time_zone) values (${b.id}, 'UTC')`)), code('42501'))
  await assert.rejects(withTenant(a.id, (tx) => tx.execute(sql`insert into meetings (institution_id, title, host_id, provider, starts_at, ends_at)
    values (${b.id}, 'x', ${b.people[1]!.id}, 'zoom', now(), now() + interval '1 hour')`)), code('42501'))
})

test('the application role cannot delete meetings or settings, or change an invitation', async () => {
  const r = await owner.query(`select has_table_privilege('campusos_app', 'meetings', 'delete') as m, has_table_privilege('campusos_app', 'meetings_settings', 'delete') as s,
    has_table_privilege('campusos_app', 'meetings_invites', 'update') as i`)
  assert.deepEqual(r.rows[0], { m: false, s: false, i: false })
})

test('the database refuses a link to another host', async () => {
  const c = await college()
  await assert.rejects(meeting(c, 1, { url: 'https://zoom.us.evil.test/j/1' }), code('23514'))
})

test('a cancelled meeting cannot hold a link', async () => {
  const c = await college()
  await assert.rejects(meeting(c, 1, { status: 'cancelled' }), code('23514'))
})

test('the purge removes links after 24 hours, opens after 90 days and meetings after 400', async () => {
  const c = await college()
  const fresh = await meeting(c, 1, { starts: '-24 hours' }) // ended 23 hours ago
  const stale = await meeting(c, 1, { starts: '-26 hours' }) // ended 25 hours ago
  const old = await meeting(c, 1, { starts: '-399 days', url: null })
  const gone = await meeting(c, 1, { starts: '-401 days', url: null })
  await open(c, fresh, 2, '89 days')
  await open(c, fresh, 3, '91 days')
  const purged = (await owner.query('select dpdp_retention.purge_meetings($1) as r', [c.id])).rows[0]!.r
  assert.deepEqual(purged, { meetings_links: 1, meetings_opens: 1, meetings: 1 })
  assert.equal((await row(fresh))!.url, LINK)
  assert.equal((await row(stale))!.url, null)
  assert.ok(await row(old))
  assert.equal(await row(gone), undefined)
  assert.equal(await count('meetings_opens', c.id), 1)
  await assert.rejects(withTenant(c.id, (tx) => tx.execute(sql`select dpdp_retention.purge_meetings(${c.id}::uuid)`)), code('42501'))
})

const erase = (c: College, user: number) => withTenant(c.id, async (tx) =>
  (await tx.execute(sql`select dpdp_subject.erase_meetings(${c.people[user]!.id}) as r`)).rows[0]!.r)

test('erase changes nothing for a person who is not erased', async () => {
  const c = await college()
  const id = await meeting(c, 1)
  await invite(c, id, { kind: 'user', user: 1 })
  await open(c, id, 1)
  const before = await row(id)
  assert.deepEqual(await erase(c, 1), { meetings: 0, meetings_invites: 0, meetings_opens: 0 })
  assert.deepEqual(await row(id), before)
  assert.equal(await count('meetings_invites', c.id), 1)
  assert.equal(await count('meetings_opens', c.id), 1)
})

test('erasing a host cancels the coming meetings and removes their title and link', async () => {
  const c = await college()
  const coming = await meeting(c, 1, { title: 'Call with Asha' })
  const past = await meeting(c, 1, { starts: '-3 hours', title: 'Earlier call' })
  const other = await meeting(c, 2)
  await invite(c, other, { kind: 'user', user: 1 })
  await open(c, other, 1)
  await owner.query('update users set erased_at = now() where id = $1', [c.people[1]!.id])
  assert.deepEqual(await erase(c, 1), { meetings: 2, meetings_invites: 1, meetings_opens: 1 })
  assert.deepEqual(await row(coming), { title: '[erased]', note: null, url: null, status: 'cancelled' })
  assert.deepEqual(await row(past), { title: '[erased]', note: null, url: null, status: 'scheduled' })
  assert.equal((await row(other))!.url, LINK)
})

test('erasing a pupil removes the invitation of the parents and the title that may name the pupil', async () => {
  const c = await college()
  await academy(owner, c, { faculty: c.people[1]!.id, student: c.people[3]!.id })
  const id = await meeting(c, 1, { title: 'About Ravi' })
  await invite(c, id, { kind: 'student_parents', student: 3 })
  await owner.query('update users set erased_at = now() where id = $1', [c.people[3]!.id])
  assert.deepEqual(await erase(c, 3), { meetings: 1, meetings_invites: 1, meetings_opens: 0 })
  assert.equal((await row(id))!.title, '[erased]')
  assert.equal((await row(id))!.url, LINK)
})

test('erasing a host removes a note left under an already erased title', async () => {
  const c = await college()
  const id = await meeting(c, 1, { title: '[erased]' })
  await owner.query('update users set erased_at = now() where id = $1', [c.people[1]!.id])
  await erase(c, 1)
  assert.equal((await row(id))!.note, null)
})
