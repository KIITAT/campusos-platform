import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { like, sql } from 'drizzle-orm'
import { authDb, institutions, users, withTenant } from '@campusos/db'
import { addRooms, allocate, createBlock, createMess, createPlan, rate, subscribe, type Actor } from './api'

/**
 * NEW-390: hostel 0006 (mess, room requests) and 0007 (tickets) each replaced erase_hostel and purge_hostel, so
 * whichever ran last silently dropped the other's tables. Hostel 0008 redefines both last, over every table.
 */

const SLUG = 'hostel-privacy-all'
let n = 0

after(async () => {
  await authDb.delete(institutions).where(like(institutions.slug, `${SLUG}%`))
})

async function campus() {
  const tag = `${SLUG}-${++n}`
  const [i] = await authDb.insert(institutions).values({ slug: tag, name: 'Privacy College', allowedEmailDomains: [`${tag}.test`] }).returning({ id: institutions.id })
  const id = i!.id
  const people = await authDb
    .insert(users)
    .values([
      { email: `adm@${tag}.test`, institutionId: id, role: 'institution_admin', name: 'Adm' },
      { email: `warden@${tag}.test`, institutionId: id, role: 'hostel_staff', name: 'Warden' },
      { email: `s1@${tag}.test`, institutionId: id, role: 'student', name: 'One' },
    ])
    .returning({ id: users.id })
  const A = (k: number, role: Actor['role']): Actor => ({ id: people[k]!.id, email: `x${k}@${tag}.test`, role, institutionId: id })
  const warden = A(1, 'hostel_staff')
  const block = await createBlock(warden, { code: 'a', name: 'A Block' })
  const rooms = await addRooms(warden, { blockId: block.id, numbers: ['101'], floor: 1, capacity: 2 })
  const s1 = A(2, 'student')
  await allocate(warden, { roomId: rooms[0]!.id, studentId: s1.id, allocatedOn: '2026-01-05' })
  const mess = await createMess(warden, { name: 'Main mess', blockId: block.id })
  const plan = await createPlan(A(0, 'institution_admin'), { messId: mess.id, name: 'Full board', monthlyFee: '3,000' })
  await subscribe(warden, { planId: plan.id, studentId: s1.id, from: '2026-03-01' })
  return { id, s1, warden, blockId: block.id, roomId: rooms[0]!.id, messId: mess.id }
}

const ticket = (c: Awaited<ReturnType<typeof campus>>, extra = sql``) =>
  withTenant(c.id, (tx) =>
    tx.execute(sql`
      insert into hostel_tickets (institution_id, category, title, description, raised_by, student_id, block_id, room_id, floor, due_at, level_due_at ${extra})
      values (${c.id}, 'water', 'No water at all', 'The tap has been dry since morning', ${c.s1.id}, ${c.s1.id}, ${c.blockId}, ${c.roomId}, 1, now() + interval '1 day', now() + interval '1 hour')
      returning id`),
  )

test('erasing one student clears their mess rating comment and their maintenance ticket words', async () => {
  const c = await campus()
  await rate(c.s1, { meal: 'lunch', stars: 2, comment: 'Found a hair in it' })
  const t = (await ticket(c)).rows[0] as { id: string }
  const r = (await authDb.execute(sql`select dpdp_subject.erase_hostel(${c.s1.id}) as r`)).rows[0] as { r: Record<string, number> }
  assert.equal(r.r.hostel_mess_ratings, 1)
  assert.equal(r.r.hostel_tickets, 1)
  const left = (await withTenant(c.id, (tx) =>
    tx.execute(sql`select (select comment from hostel_mess_ratings where student_id = ${c.s1.id}) as comment,
                          (select title from hostel_tickets where id = ${t.id}) as title,
                          (select description from hostel_tickets where id = ${t.id}) as description`))).rows[0] as { comment: string | null; title: string; description: string }
  assert.equal(left.comment, null)
  assert.equal(left.title, '[erased]')
  assert.equal(left.description, '[erased]')
})

test('the retention purge of one institution drops an old mess rating and an old closed ticket together', async () => {
  const c = await campus()
  await authDb.execute(sql`
    insert into hostel_mess_ratings (institution_id, student_id, mess_id, on_date, meal, stars)
    values (${c.id}, ${c.s1.id}, ${c.messId}, current_date - 400, 'dinner', 2)`)
  const t = (await ticket(c)).rows[0] as { id: string }
  await withTenant(c.id, (tx) =>
    tx.execute(sql`update hostel_tickets set status = 'cancelled', closed_at = now() - interval '4 years', closed_reason = 'cancelled' where id = ${t.id}`))
  const r = (await authDb.execute(sql`select dpdp_retention.purge_hostel(${c.id}::uuid) as r`)).rows[0] as { r: Record<string, number> }
  assert.equal(r.r.hostel_mess_ratings, 1)
  assert.equal(r.r.hostel_tickets, 1)
  assert.equal(((await withTenant(c.id, (tx) => tx.execute(sql`select count(*)::int as n from hostel_tickets`))).rows[0] as { n: number }).n, 0)
})
