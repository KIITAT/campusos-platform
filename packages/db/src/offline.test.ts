import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test, type TestContext } from 'node:test'
import { eq, sql } from 'drizzle-orm'
import { authDb, withTenant } from './client'
import { eraseSubject, exportSubject } from './dpdp'
import { EXPORT_POLICY } from './dpdp-policy'
import { RATE_LIMITS } from './rate-limit'
import { institutions, users } from './schema'

/** P2-34, step c1: the offline switch, device keys and held commands, each inside one institution. */

const TABLES = ['offline_settings', 'offline_devices', 'offline_held']
const KEY = 'A'.repeat(43) + '='

async function actor(t: TestContext) {
  const [inst] = await authDb.insert(institutions).values({ slug: 'off-' + randomUUID(), name: 'Offline test' }).returning()
  t.after(async () => { await authDb.delete(institutions).where(eq(institutions.id, inst!.id)) })
  const [user] = await authDb.insert(users).values({ institutionId: inst!.id, role: 'accounts_staff' }).returning()
  return { institutionId: inst!.id, id: user!.id }
}
type Who = { institutionId: string; id: string }
const inside = (a: Who, q: ReturnType<typeof sql>) => withTenant(a.institutionId, (tx) => tx.execute(q))
const code = (expected: string) => (error: unknown) => (error as { cause?: { code?: string } }).cause?.code === expected

const setting = (a: Who, into = a) => inside(a, sql`insert into offline_settings (institution_id, enabled) values (${into.institutionId}, true)`)
const device = (a: Who, into = a, dataKey = KEY) => inside(a, sql`insert into offline_devices (institution_id, user_id, code, label, data_key)
  values (${into.institutionId}, ${into.id}, 'A7K2', 'Office PC', ${dataKey})`)
const held = (a: Who, commandId: string, into = a, body: string | null = '{}') => inside(a, sql`insert into offline_held (institution_id, id, author_id, handed_by, kind, summary, body, code, message, uncertain, captured_at)
  values (${into.institutionId}, ${commandId}, ${into.id}, ${into.id}, 'fees.payment', 'Slip A7K2-0001', ${body}::jsonb, 'period_closed', 'closed', false, now())`)

test('0027 is journalled', () => {
  const read = (file: string) => JSON.parse(readFileSync(new URL('../migrations/meta/' + file, import.meta.url), 'utf8'))
  assert.equal(read('_journal.json').entries.find((e: { idx: number }) => e.idx === 27)?.tag, '0027_offline')
  for (const t of TABLES) assert.ok(read('0027_snapshot.json').tables['public.' + t])
})

test('another institution sees and writes none of the three tables', async (t) => {
  const a = await actor(t), b = await actor(t)
  await setting(a); await device(a); await held(a, randomUUID())
  for (const table of TABLES) {
    assert.equal((await inside(a, sql.raw(`select 1 from ${table}`))).rows.length, 1, table)
    assert.equal((await inside(b, sql.raw(`select 1 from ${table}`))).rows.length, 0, table)
  }
  await assert.rejects(setting(b, a), code('42501'))
  await assert.rejects(device(b, a), code('42501'))
  await assert.rejects(held(b, randomUUID(), a), code('42501'))
})

test('the application role can never delete or truncate', async (t) => {
  const a = await actor(t)
  await setting(a); await device(a); await held(a, randomUUID())
  for (const table of TABLES) {
    await assert.rejects(inside(a, sql.raw(`delete from ${table}`)), code('42501'), table)
    await assert.rejects(inside(a, sql.raw(`truncate ${table}`)), code('42501'), table)
  }
})

test('a held row keeps its body until settled, and none after', async (t) => {
  const a = await actor(t)
  const id = randomUUID()
  await assert.rejects(held(a, randomUUID(), a, null), code('23514'))
  await held(a, id)
  await assert.rejects(inside(a, sql`update offline_held set outcome = 'not_needed', settled_at = now(), body = null where id = ${id}`), code('23514'))
  await assert.rejects(inside(a, sql`update offline_held set outcome = 'not_needed', settled_at = now(), settled_note = 'not needed now' where id = ${id}`), code('23514'))
  await inside(a, sql`update offline_held set outcome = 'not_needed', settled_at = now(), settled_note = 'not needed now', body = null where id = ${id}`)
})

test('a device key has the shape of 32 bytes', async (t) => {
  const a = await actor(t)
  await assert.rejects(device(a, a, 'short'), code('23514'))
})

test('the same command id in two institutions is two records', async (t) => {
  const a = await actor(t), b = await actor(t)
  const id = randomUUID()
  await held(a, id); await held(b, id)
})

test('deleting an institution removes its rows', async (t) => {
  const a = await actor(t)
  await setting(a); await device(a); await held(a, randomUUID())
  await authDb.delete(institutions).where(eq(institutions.id, a.institutionId))
  for (const table of TABLES) {
    assert.equal((await authDb.execute(sql`select 1 from ${sql.raw(table)} where institution_id = ${a.institutionId}`)).rows.length, 0, table)
  }
})

test('the export leaves out the key and the bodies, and the limits are declared', () => {
  assert.equal(EXPORT_POLICY.offline_settings, 'exclude')
  assert.deepEqual(EXPORT_POLICY.offline_devices, { omit: ['data_key'] })
  assert.deepEqual(EXPORT_POLICY.offline_held, { omit: ['body', 'message', 'summary'] })
  const limits = RATE_LIMITS as Record<string, { limit: number; windowSeconds: number }>
  assert.deepEqual(limits['offline.read'], { limit: 60, windowSeconds: 60 })
  assert.deepEqual(limits['offline.write'], { limit: 300, windowSeconds: 60 })
})

const person = async (a: Who, role: 'student' | 'accounts_staff' | 'institution_admin', name: string) =>
  (await authDb.insert(users).values({ institutionId: a.institutionId, role, name }).returning())[0]!.id
const refused = (a: Who, q: ReturnType<typeof sql>, what: string) => assert.rejects(inside(a, q), code('23514'), what)
const one = async (q: ReturnType<typeof sql>) => (await authDb.execute<Record<string, unknown>>(q)).rows[0]!
const settle = (id: string, by: string) => sql`update offline_held set outcome = 'not_needed', settled_by = ${by}, settled_at = now(), settled_note = 'not needed now', body = null, summary = kind, message = '' where id = ${id}`

test('an open held row keeps what was sent, and a settled one never changes', async (t) => {
  const a = await actor(t)
  const id = randomUUID()
  await held(a, id)
  for (const set of ["body = '{\"amount\":\"1\"}'", "author_id = null", "handed_by = null", "kind = 'fees.other'", "slip_ref = 'A7K2-0002'", "captured_at = now() + interval '1 day'", "received_at = now() + interval '1 day'", "summary = 'other'", "outcome = 'not_needed', settled_at = now(), settled_note = 'not needed now', body = null, kind = 'fees.other'"]) {
    await refused(a, sql`update offline_held set ${sql.raw(set)} where id = ${id}`, set)
  }
  await inside(a, settle(id, a.id))
  await refused(a, sql`update offline_held set outcome = null, settled_at = null, settled_note = null, body = '{}' where id = ${id}`, 'reopen')
  await refused(a, sql`update offline_held set settled_note = 'rewritten later' where id = ${id}`, 'note')
  await refused(a, sql`update offline_held set settled_by = null where id = ${id}`, 'settler')
})

test('a device only records when it was seen and that it was removed', async (t) => {
  const a = await actor(t)
  await device(a)
  const other = await person(a, 'accounts_staff', 'Other')
  for (const set of [`data_key = '${'B'.repeat(43)}='`, `user_id = '${other}'`, "code = 'B7K2'", "label = 'erased'"]) {
    await refused(a, sql`update offline_devices set ${sql.raw(set)}`, set)
  }
  await inside(a, sql`update offline_devices set last_seen_at = now()`)
  await inside(a, sql`update offline_devices set revoked_at = now()`)
  await refused(a, sql`update offline_devices set revoked_at = null`, 'unrevoke')
})

test('removing a person still empties the references to them', async (t) => {
  const a = await actor(t)
  const gone = { institutionId: a.institutionId, id: await person(a, 'accounts_staff', 'Gone') }
  const open = randomUUID(), done = randomUUID()
  await device(gone)
  await inside(a, sql`insert into offline_held (institution_id, id, device_id, author_id, handed_by, kind, summary, body, code, message, uncertain, captured_at)
    select ${a.institutionId}, x, (select id from offline_devices), ${gone.id}, ${gone.id}, 'fees.payment', 'Slip', '{}', 'period_closed', 'closed', false, now() from unnest(array[${open}, ${done}]::uuid[]) x`)
  await inside(a, settle(done, gone.id))
  await authDb.delete(users).where(eq(users.id, gone.id))
  const left = await one(sql`select count(*)::int as n from offline_held where institution_id = ${a.institutionId} and author_id is null and handed_by is null and device_id is null and settled_by is null`)
  assert.equal(left.n, 2)
})

test('erasing a person reaches the waiting entries that name them, and their device', async (t) => {
  const a = await actor(t)
  const admin = await person(a, 'institution_admin', 'Admin')
  const pupil = await person(a, 'student', 'Asha Verma')
  const theirs = randomUUID(), unrelated = randomUUID()
  await held(a, theirs, a, JSON.stringify({ studentId: pupil, amount: '100', notes: 'Asha paid for her brother' }))
  await held(a, unrelated, a, JSON.stringify({ studentId: 'somebody-else' }))
  const about = async () => (await exportSubject(a.institutionId, pupil)).records['about.offline_about.offline_held'] ?? []
  const [found] = (await about()) as Record<string, unknown>[]
  assert.equal(found!.id, theirs)
  for (const hidden of ['body', 'summary', 'message']) assert.ok(!(hidden in found!), hidden)

  const by = { actorId: admin, reason: 'test erasure' }
  const receipt = await eraseSubject(a.institutionId, pupil, by)
  assert.equal(receipt.redacted.offline_held, 1)
  // The receipt says what stayed: the ids, the figures and the payment details of the open entry (NEW-1790).
  assert.ok(receipt.retained['about.offline_about.offline_held'], 'the open entry is reported as kept')
  assert.match(receipt.retainedBecause.offline_held!, /cheque number, IFSC and account number/)
  const row = await one(sql`select summary, message, body from offline_held where id = ${theirs}`)
  assert.deepEqual(row, { summary: 'erased', message: '', body: { studentId: pupil, amount: '100' } })
  assert.equal((await one(sql`select summary from offline_held where id = ${unrelated}`)).summary, 'Slip A7K2-0001')
  // Erasure lets the words go, not be rewritten (NEW-1791).
  for (const set of ["summary = 'anything new'", "message = 'anything new'"]) await refused(a, sql`update offline_held set ${sql.raw(set)} where id = ${theirs}`, set)
  await inside(a, settle(theirs, admin))

  await device(a)
  const own = await eraseSubject(a.institutionId, a.id, by)
  assert.equal(own.redacted.offline_devices, 1)
  assert.equal(own.retained['offline_devices.user_id'], 1)
  assert.match(own.retainedBecause.offline_devices!, /code and encryption key/)
  const d = await one(sql`select label, data_key, revoked_at from offline_devices where user_id = ${a.id}`)
  assert.equal(d.label, 'erased')
  assert.ok(d.revoked_at)
  assert.equal(d.data_key, KEY) // kept: it is what opens entries still waiting on the device
  await refused(a, sql`update offline_devices set label = 'Asha again' where user_id = ${a.id}`, 'relabel')
})
