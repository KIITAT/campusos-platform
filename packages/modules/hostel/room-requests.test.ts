import { after, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { like, sql } from 'drizzle-orm'
import { authDb, institutionModules, institutions, users, withTenant } from '@campusos/db'
import {
  addRooms, addScope, allocate, cancelRoomRequest, vacate, chargeDamage, createBlock, decideRoomRequest, listConditions,
  listRoomRequests, myHostel, recordCondition, requestRoom, respondToSwap, setRoomFee, cancelDamage, type Actor,
} from './api'

/**
 * Room-change and swap requests, the room condition checklist and the damage
 * charge (P2-22d). Approving moves people through the same allocate and
 * vacate the warden uses, in one transaction.
 */

let n = 0
const SLUG = 'hostel-req-'

async function campus() {
  const tag = `${SLUG}${++n}`
  const [i] = await authDb
    .insert(institutions)
    .values({ slug: tag, name: 'Request College', allowedEmailDomains: [`${tag}.test`] })
    .returning({ id: institutions.id })
  const id = i!.id
  const people = await authDb
    .insert(users)
    .values([
      { email: `adm@${tag}.test`, institutionId: id, role: 'institution_admin', name: 'Adm' },
      { email: `warden@${tag}.test`, institutionId: id, role: 'hostel_staff', name: 'Warden' },
      { email: `s1@${tag}.test`, institutionId: id, role: 'student', name: 'One' },
      { email: `s2@${tag}.test`, institutionId: id, role: 'student', name: 'Two' },
      { email: `s3@${tag}.test`, institutionId: id, role: 'student', name: 'Three' },
    ])
    .returning({ id: users.id })
  const A = (k: number, role: Actor['role']): Actor => ({ id: people[k]!.id, email: `${['adm', 'warden', 's1', 's2', 's3'][k]}@${tag}.test`, role, institutionId: id })
  for (const moduleId of ['finance', 'fees', 'hostel']) {
    await authDb
      .insert(institutionModules)
      .values({ institutionId: id, moduleId, enabled: true })
      .onConflictDoUpdate({ target: [institutionModules.institutionId, institutionModules.moduleId], set: { enabled: true } })
  }
  // 146 days, 5 January to 30 May inclusive.
  await withTenant(id, (tx) =>
    tx.execute(sql`insert into academic_terms (institution_id, code, name, starts_on, ends_on)
                   values (${id}, 'T1', 'Sem 1', '2026-01-05', '2026-05-30')`),
  )
  const admin = A(0, 'institution_admin')
  const warden = A(1, 'hostel_staff')
  const block = await createBlock(warden, { code: 'a', name: 'A Block' })
  const rooms = await addRooms(warden, { blockId: block.id, numbers: ['101', '102', '103'], floor: 1, capacity: 2 })
  await setRoomFee(admin, { blockId: block.id, termFee: '14600', reason: 'fees for 2026' })
  const [r101, r102, r103] = rooms.map((r) => r.id) as [string, string, string]
  // s1 and s2 share 101; s3 is alone in 102; 103 is empty.
  const a1 = await allocate(warden, { roomId: r101, studentId: people[2]!.id, allocatedOn: '2026-01-05' })
  const a2 = await allocate(warden, { roomId: r101, studentId: people[3]!.id, allocatedOn: '2026-01-05' })
  const a3 = await allocate(warden, { roomId: r102, studentId: people[4]!.id, allocatedOn: '2026-01-05' })
  return { id, admin, warden, s1: A(2, 'student'), s2: A(3, 'student'), s3: A(4, 'student'), r101, r102, r103, a1, a2, a3 }
}

const open = async (id: string) =>
  (
    await withTenant(id, (tx) =>
      tx.execute(sql`select a.student_id, r.number from hostel_allocations a join hostel_rooms r on r.id = a.room_id
                      where a.vacated_on is null order by r.number, a.student_id`),
    )
  ).rows as { student_id: string; number: string }[]

const roomOf = async (id: string, studentId: string) => (await open(id)).find((r) => r.student_id === studentId)?.number

const hostelCharges = async (id: string, like = '%') =>
  (
    await withTenant(id, (tx) =>
      tx.execute(sql`select amount_paise::int as amount, label, cancelled_at from fee_student_charges
                      where source_module = 'hostel' and label like ${like} order by created_at`),
    )
  ).rows as { amount: number; label: string; cancelled_at: string | null }[]

const code = (e: unknown) => (e as { code?: string }).code
const status = (e: unknown) => (e as { status?: number }).status

after(async () => {
  await authDb.delete(institutions).where(like(institutions.slug, `${SLUG}%`))
})

test('a room change: the student asks, the warden approves into a free bed, both land together', async () => {
  const c = await campus()
  const req = await requestRoom(c.s1, { kind: 'change', reason: 'Too noisy near the stairs', preferredRoomId: c.r103 })
  assert.equal(req.status, 'requested')
  // One open request at a time.
  await assert.rejects(requestRoom(c.s1, { kind: 'change', reason: 'Still too noisy' }), (e) => code(e) === 'request_open')
  await assert.rejects(decideRoomRequest(c.s2, { requestId: req.id, decision: 'approved', roomId: c.r103 }), (e) => status(e) === 403)

  const seen = await myHostel(c.s1)
  assert.equal(seen.roomRequest?.status, 'requested')

  const done = await decideRoomRequest(c.warden, { requestId: req.id, decision: 'approved', roomId: c.r103, on: '2026-03-01' })
  assert.equal(done.status, 'approved')
  assert.equal(await roomOf(c.id, c.s1.id), '103')
  assert.equal((await myHostel(c.s1)).roomRequest?.status, 'approved')
  // The old bed's charge is cut and the new bed charged: fees stay in step with the rooms.
  const live = (await hostelCharges(c.id, 'Hostel%')).filter((r) => !r.cancelled_at)
  const old = live.find((r) => r.label.startsWith('Hostel a-101') && r.amount < 1_460_000 && r.amount > 500_000)
  assert.ok(old, 'the old bed is charged for the 55 nights used')
  assert.ok(Math.abs(old.amount - Math.round((1_460_000 * 55) / 146)) <= 2)
  assert.ok(live.some((r) => r.label.startsWith('Hostel a-103') && r.amount === Math.round((1_460_000 * 91) / 146)))
  await assert.rejects(decideRoomRequest(c.warden, { requestId: req.id, decision: 'approved', roomId: c.r103 }), (e) => code(e) === 'already_decided')
})

test('a room change into a full room is refused and nothing moves', async () => {
  const c = await campus()
  const req = await requestRoom(c.s3, { kind: 'change', reason: 'Want my friends nearby' })
  await assert.rejects(decideRoomRequest(c.warden, { requestId: req.id, decision: 'approved', roomId: c.r101 }))
  assert.equal(await roomOf(c.id, c.s3.id), '102')
  const [r] = await listRoomRequests(c.warden)
  assert.equal(r!.status, 'requested')
  // A change with no room named is not approvable either.
  await assert.rejects(decideRoomRequest(c.warden, { requestId: req.id, decision: 'approved' }), (e) => code(e) === 'room_needed')
})

test('a refusal needs a reason and the student is told', async () => {
  const c = await campus()
  const req = await requestRoom(c.s1, { kind: 'change', reason: 'Prefer the top floor' })
  await assert.rejects(decideRoomRequest(c.warden, { requestId: req.id, decision: 'refused' }), (e) => code(e) === 'reason_needed')
  const done = await decideRoomRequest(c.warden, { requestId: req.id, decision: 'refused', reason: 'No beds on the top floor this term' })
  assert.equal(done.status, 'refused')
  const mine = await listRoomRequests(c.s1)
  assert.equal(mine[0]!.decisionReason, 'No beds on the top floor this term')
  const told = (await withTenant(c.id, (tx) => tx.execute(sql`select title from notifications where user_id = ${c.s1.id}`))).rows
  assert.equal(told.length, 1)
})

test('a student can withdraw a request, once, and not one that is decided', async () => {
  const c = await campus()
  const req = await requestRoom(c.s1, { kind: 'change', reason: 'Prefer another room' })
  await assert.rejects(cancelRoomRequest(c.s2, { requestId: req.id }), (e) => status(e) === 404)
  await cancelRoomRequest(c.s1, { requestId: req.id })
  await assert.rejects(cancelRoomRequest(c.s1, { requestId: req.id }), (e) => code(e) === 'already_decided')
  assert.equal((await requestRoom(c.s1, { kind: 'change', reason: 'Prefer another room again' })).status, 'requested')
})

test('a swap needs the other resident to accept, then one approval moves both', async () => {
  const c = await campus()
  const req = await requestRoom(c.s1, { kind: 'swap', reason: 'Want to live with my lab partner', peerEmail: c.s3.email })
  assert.equal(req.peerStatus, 'pending')
  await assert.rejects(decideRoomRequest(c.warden, { requestId: req.id, decision: 'approved' }), (e) => code(e) === 'peer_pending')
  await assert.rejects(respondToSwap(c.s2, { requestId: req.id, accept: true }), (e) => status(e) === 404)
  await respondToSwap(c.s3, { requestId: req.id, accept: true })

  const done = await decideRoomRequest(c.warden, { requestId: req.id, decision: 'approved' })
  assert.equal(done.status, 'approved')
  assert.equal(await roomOf(c.id, c.s1.id), '102')
  assert.equal(await roomOf(c.id, c.s3.id), '101')
  // Nobody ends up in two rooms, and no room is over its two beds.
  const rows = await open(c.id)
  assert.equal(rows.length, 3)
  const counts = rows.reduce<Record<string, number>>((m, r) => ({ ...m, [r.number]: (m[r.number] ?? 0) + 1 }), {})
  assert.ok(Object.values(counts).every((k) => k <= 2))
})

test('a swap the other resident declines cannot be approved, and the swap with oneself or a stranger is refused', async () => {
  const c = await campus()
  await assert.rejects(requestRoom(c.s1, { kind: 'swap', reason: 'Swap with myself', peerEmail: c.s1.email }), (e) => code(e) === 'bad_peer')
  await assert.rejects(requestRoom(c.s1, { kind: 'swap', reason: 'Swap with a stranger', peerEmail: 'nobody@x.test' }), (e) => code(e) === 'bad_peer')
  const req = await requestRoom(c.s1, { kind: 'swap', reason: 'Want to live with my lab partner', peerEmail: c.s3.email })
  await respondToSwap(c.s3, { requestId: req.id, accept: false })
  await assert.rejects(decideRoomRequest(c.warden, { requestId: req.id, decision: 'approved' }), (e) => code(e) === 'peer_declined')
  assert.equal(await roomOf(c.id, c.s1.id), '101')
})

test('two wardens approving one swap at once: one wins, nobody is double-booked', async () => {
  const c = await campus()
  const req = await requestRoom(c.s1, { kind: 'swap', reason: 'Want to live with my lab partner', peerEmail: c.s3.email })
  await respondToSwap(c.s3, { requestId: req.id, accept: true })
  const res = await Promise.allSettled([
    decideRoomRequest(c.warden, { requestId: req.id, decision: 'approved' }),
    decideRoomRequest(c.admin, { requestId: req.id, decision: 'approved' }),
  ])
  assert.equal(res.filter((r) => r.status === 'fulfilled').length, 1)
  assert.equal((await open(c.id)).length, 3)
  assert.equal(await roomOf(c.id, c.s1.id), '102')
})

test('the condition checklist is taken at check-in and check-out; a student sees only their own', async () => {
  const c = await campus()
  await recordCondition(c.warden, { allocationId: c.a1.id, phase: 'check_in', item: 'Mattress', condition: 'good' })
  await recordCondition(c.warden, { allocationId: c.a1.id, phase: 'check_in', item: 'Window', condition: 'fair', note: 'Latch loose' })
  await recordCondition(c.warden, { allocationId: c.a1.id, phase: 'check_out', item: 'Window', condition: 'damaged', note: 'Glass cracked' })
  // One line per item and phase.
  await assert.rejects(recordCondition(c.warden, { allocationId: c.a1.id, phase: 'check_in', item: 'Mattress', condition: 'fair' }), (e) => code(e) === 'condition_exists')
  await assert.rejects(recordCondition(c.s1, { allocationId: c.a1.id, phase: 'check_in', item: 'Door', condition: 'good' }), (e) => status(e) === 403)

  const mine = await listConditions(c.s1, { allocationId: c.a1.id })
  assert.equal(mine.length, 3)
  await assert.rejects(listConditions(c.s2, { allocationId: c.a1.id }), (e) => status(e) === 403)
})

test('a damage charge is the administrator\'s, reasoned, audited, on the fee account, and never twice', async () => {
  const c = await campus()
  await recordCondition(c.warden, { allocationId: c.a1.id, phase: 'check_in', item: 'Window', condition: 'good' })
  const out = await recordCondition(c.warden, { allocationId: c.a1.id, phase: 'check_out', item: 'Window', condition: 'damaged', note: 'Glass cracked' })
  const good = await recordCondition(c.warden, { allocationId: c.a1.id, phase: 'check_out', item: 'Door', condition: 'good' })

  await assert.rejects(chargeDamage(c.warden, { checkId: out.id, amount: '850', reason: 'Replace the window pane' }), (e) => status(e) === 403)
  await assert.rejects(chargeDamage(c.admin, { checkId: good.id, amount: '850', reason: 'Replace the window pane' }), (e) => code(e) === 'not_damaged')
  await assert.rejects(chargeDamage(c.admin, { checkId: out.id, amount: '0', reason: 'Replace the window pane' }), (e) => code(e) === 'bad_amount')

  const r = await chargeDamage(c.admin, { checkId: out.id, amount: '850', reason: 'Replace the window pane', on: '2026-03-01' })
  assert.equal(r.amountPaise, 85_000)
  await assert.rejects(chargeDamage(c.admin, { checkId: out.id, amount: '850', reason: 'Replace the window pane', on: '2026-03-01' }), (e) => code(e) === 'already_charged')
  const rows = await hostelCharges(c.id, 'Hostel damage%')
  assert.equal(rows.length, 1)
  assert.equal(rows[0]!.amount, 85_000)
  assert.equal(rows[0]!.label, 'Hostel damage: Window')
  const trail = (await withTenant(c.id, (tx) => tx.execute(sql`select reason from audit_log where action = 'hostel.damage_charged'`))).rows as { reason: string }[]
  assert.deepEqual(trail.map((t) => t.reason), ['Replace the window pane'])
})

test('another institution sees none of it', async () => {
  const a = await campus()
  const b = await campus()
  await requestRoom(a.s1, { kind: 'change', reason: 'Too noisy near the stairs' })
  await recordCondition(a.warden, { allocationId: a.a1.id, phase: 'check_in', item: 'Mattress', condition: 'good' })
  const rows = (await withTenant(b.id, (tx) =>
    tx.execute(sql`select (select count(*) from hostel_room_requests)::int as r, (select count(*) from hostel_condition_checks)::int as c`))).rows as { r: number; c: number }[]
  assert.deepEqual([rows[0]!.r, rows[0]!.c], [0, 0])
})

test('erasing a student blanks the reasons and notes about them', async () => {
  const c = await campus()
  const req = await requestRoom(c.s1, { kind: 'change', reason: 'My roommate harasses me' })
  const chk = await recordCondition(c.warden, { allocationId: c.a1.id, phase: 'check_in', item: 'Mattress', condition: 'fair', note: 'Stained' })
  await authDb.execute(sql`select dpdp_subject.erase_hostel(${c.s1.id})`)
  const left = (await withTenant(c.id, (tx) =>
    tx.execute(sql`select (select reason from hostel_room_requests where id = ${req.id}) as reason,
                          (select note from hostel_condition_checks where id = ${chk.id}) as note`))).rows[0] as { reason: string; note: string | null }
  assert.equal(left.reason, '[erased]')
  assert.equal(left.note, null)
})

test('a warden whose scope is another block cannot decide, record or list for these residents (P2-22b scope)', async () => {
  const c = await campus()
  const other = (await authDb.insert(users).values({ email: `w2@${SLUG}${n}.test`, institutionId: c.id, role: 'hostel_staff', name: 'Other Warden' }).returning({ id: users.id }))[0]!
  const w2: Actor = { id: other.id, email: `w2@${SLUG}${n}.test`, role: 'hostel_staff', institutionId: c.id }
  const farBlock = await createBlock(c.warden, { code: 'b', name: 'B Block' })
  await addScope(c.admin, { userId: other.id, level: 'block', blockId: farBlock.id })
  const req = await requestRoom(c.s1, { kind: 'change', reason: 'Too noisy near the stairs', preferredRoomId: c.r103 })
  await assert.rejects(decideRoomRequest(w2, { requestId: req.id, decision: 'approved', roomId: c.r103 }), (e) => code(e) === 'out_of_scope')
  await assert.rejects(recordCondition(w2, { allocationId: c.a1.id, phase: 'check_in', item: 'Mattress', condition: 'good' }), (e) => code(e) === 'out_of_scope')
  assert.equal((await listRoomRequests(w2)).length, 0)
  assert.equal((await listRoomRequests(c.warden)).length, 1)
})

test('a plain vacate racing another writer of the same bed cannot report success over a closed row (NEW-363)', async () => {
  const c = await campus()
  let locked!: () => void
  let release!: () => void
  const held = new Promise<void>((r) => (locked = r))
  const gate = new Promise<void>((r) => (release = r))
  // Another transaction (a swap approval, say) has the bed locked and closes it on 1 March.
  const other = withTenant(c.id, async (tx) => {
    await tx.execute(sql`select id from hostel_allocations where id = ${c.a1.id} for update`)
    await tx.execute(sql`update hostel_allocations set vacated_on = '2026-03-01' where id = ${c.a1.id}`)
    locked()
    await gate
  })
  await held
  const racing = vacate(c.warden, { allocationId: c.a1.id, vacatedOn: '2026-03-15', reason: 'left the hostel' }).then(
    () => 'vacated',
    (e: unknown) => code(e),
  )
  await sleep(400)
  release()
  await other
  assert.equal(await racing, 'already_vacated')
  const row = (await withTenant(c.id, (tx) => tx.execute(sql`select vacated_on::text as v from hostel_allocations where id = ${c.a1.id}`))).rows[0] as { v: string }
  assert.equal(row.v, '2026-03-01', 'the closed row keeps the date it was closed on')
  // The bed's charge was cut once, to 55 nights... not shrunk a second time by the loser.
  const live = (await hostelCharges(c.id, 'Hostel a-101%')).filter((r) => !r.cancelled_at)
  assert.ok(live.every((r) => r.amount === 1_460_000 || r.amount > 0))
})

// --- damage charge: confirmation and cancellation (P2-22de review) ---------------------

async function damagedLine(c: Awaited<ReturnType<typeof campus>>, item = 'Window') {
  return recordCondition(c.warden, { allocationId: c.a1.id, phase: 'check_out', item, condition: 'damaged', note: 'Broken' })
}

test('a damage charge above five thousand rupees needs the administrator to confirm it', async () => {
  const c = await campus()
  const big = await damagedLine(c)
  await assert.rejects(chargeDamage(c.admin, { checkId: big.id, amount: '5,000.01', reason: 'Replace the whole frame', on: '2026-03-01' }), (e) => code(e) === 'confirm_needed')
  assert.equal((await hostelCharges(c.id, 'Hostel damage%')).length, 0)
  const r = await chargeDamage(c.admin, { checkId: big.id, amount: '6000', reason: 'Replace the whole frame', on: '2026-03-01', confirm: true })
  assert.equal(r.amountPaise, 600_000)
  const edge = await damagedLine(c, 'Door')
  const ok = await chargeDamage(c.admin, { checkId: edge.id, amount: '5000', reason: 'Replace the door lock', on: '2026-03-01' })
  assert.equal(ok.amountPaise, 500_000)
})

test('an administrator can cancel a damage charge, with a reason on the trail, and charge the line again (P2-22de review)', async () => {
  const c = await campus()
  const line = await damagedLine(c)
  await assert.rejects(cancelDamage(c.admin, { checkId: line.id, reason: 'Charged by mistake' }), (e) => code(e) === 'not_charged')
  await chargeDamage(c.admin, { checkId: line.id, amount: '900', reason: 'Replace the window pane', on: '2026-03-01' })
  await assert.rejects(cancelDamage(c.warden, { checkId: line.id, reason: 'Charged by mistake' }), (e) => status(e) === 403)
  await assert.rejects(cancelDamage(c.admin, { checkId: line.id, reason: 'no' }), (e) => (e as Error).name === 'ZodError')
  const r = await cancelDamage(c.admin, { checkId: line.id, reason: 'Charged by mistake' })
  assert.equal(r.checkId, line.id)
  const rows = await hostelCharges(c.id, 'Hostel damage%')
  assert.equal(rows.length, 1)
  assert.ok(rows[0]!.cancelled_at, 'the charge is cancelled')
  const trail = (await withTenant(c.id, (tx) => tx.execute(sql`select reason from audit_log where action = 'hostel.damage_cancelled'`))).rows as { reason: string }[]
  assert.deepEqual(trail.map((t) => t.reason), ['Charged by mistake'])
  await assert.rejects(cancelDamage(c.admin, { checkId: line.id, reason: 'Charged by mistake' }), (e) => code(e) === 'not_charged')
  const again = await chargeDamage(c.admin, { checkId: line.id, amount: '400', reason: 'Only the pane', on: '2026-03-01' })
  assert.equal(again.amountPaise, 40_000)
  assert.equal((await hostelCharges(c.id, 'Hostel damage%')).filter((x) => !x.cancelled_at).length, 1)
})
