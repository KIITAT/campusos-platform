import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { like, sql } from 'drizzle-orm'
import { authDb, institutionModules, institutions, users, withTenant } from '@campusos/db'
import {
  addRooms, addScope, allocate, chargeMessTerm, createBlock, decideRoomRequest, requestRoom, vacate, createMess, createPlan, decideRebate, endSubscription, grantLeave, listPlans,
  listRebates, mealCounts, myMess, rate, ratingSummary, requestRebate, setMenuSlot, subscribe, weekMenu, type Actor,
} from './api'

/**
 * The mess (P2-22e): a weekly menu with diet tags, plans charged through the
 * student's fee account like a bed, a count of who is expected at each meal,
 * rebates for leave, and ratings.
 */

let n = 0
const SLUG = 'hostel-mess-'

async function campus() {
  const tag = `${SLUG}${++n}`
  const [i] = await authDb
    .insert(institutions)
    .values({ slug: tag, name: 'Mess College', allowedEmailDomains: [`${tag}.test`] })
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
  const A = (k: number, role: Actor['role']): Actor => ({ id: people[k]!.id, email: `x${k}@${tag}.test`, role, institutionId: id })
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
  const rooms = await addRooms(warden, { blockId: block.id, numbers: ['101'], floor: 1, capacity: 4 })
  for (const k of [2, 3, 4]) await allocate(warden, { roomId: rooms[0]!.id, studentId: people[k]!.id, allocatedOn: '2026-01-05' })
  const mess = await createMess(warden, { name: 'Main mess', blockId: block.id })
  const plan = await createPlan(admin, { messId: mess.id, name: 'Full board', monthlyFee: '3,000' })
  return { id, admin, warden, s1: A(2, 'student'), s2: A(3, 'student'), s3: A(4, 'student'), mess, plan, blockId: block.id }
}

const charges = async (id: string) =>
  (
    await withTenant(id, (tx) =>
      tx.execute(sql`select amount_paise::int as amount, label, cancelled_at from fee_student_charges
                      where source_module = 'hostel' and label like 'Mess%' order by created_at`),
    )
  ).rows as { amount: number; label: string; cancelled_at: string | null }[]

const code = (e: unknown) => (e as { code?: string }).code
const status = (e: unknown) => (e as { status?: number }).status

after(async () => {
  await authDb.delete(institutions).where(like(institutions.slug, `${SLUG}%`))
})

test('a plan and its monthly fee are the administrator\'s, the menu is the warden\'s', async () => {
  const c = await campus()
  await assert.rejects(createPlan(c.warden, { messId: c.mess.id, name: 'Cheap', monthlyFee: '1000' }), (e) => status(e) === 403)
  await assert.rejects(createPlan(c.s1, { messId: c.mess.id, name: 'Cheap', monthlyFee: '1000' }), (e) => status(e) === 403)
  assert.equal((await listPlans(c.s1)).length, 1)

  await setMenuSlot(c.warden, { messId: c.mess.id, weekday: 1, meal: 'lunch', diet: 'veg', items: 'Dal, rice, mixed vegetables' })
  await setMenuSlot(c.warden, { messId: c.mess.id, weekday: 1, meal: 'lunch', diet: 'non_veg', items: 'Chicken curry, rice' })
  await setMenuSlot(c.warden, { messId: c.mess.id, weekday: 1, meal: 'lunch', diet: 'jain', items: 'Dal, rice, gourd' })
  // The same slot again replaces what was there.
  await setMenuSlot(c.warden, { messId: c.mess.id, weekday: 1, meal: 'lunch', diet: 'veg', items: 'Rajma, rice' })
  await assert.rejects(setMenuSlot(c.s1, { messId: c.mess.id, weekday: 1, meal: 'lunch', diet: 'veg', items: 'Pizza' }), (e) => status(e) === 403)
  await assert.rejects(setMenuSlot(c.warden, { messId: c.mess.id, weekday: 8, meal: 'lunch', diet: 'veg', items: 'x' }))

  const menu = await weekMenu(c.s1, { messId: c.mess.id })
  const monday = menu.days.find((d) => d.weekday === 1)!
  const lunch = monday.meals.find((m) => m.meal === 'lunch')!
  assert.deepEqual(lunch.items.map((i) => [i.diet, i.items]).sort(), [['jain', 'Dal, rice, gourd'], ['non_veg', 'Chicken curry, rice'], ['veg', 'Rajma, rice']])
})

test('subscribing charges the plan through fees like a bed, once, and ending it shrinks the charge', async () => {
  const c = await campus()
  await assert.rejects(subscribe(c.warden, { planId: c.plan.id }), (e) => code(e) === 'student_required')
  const sub = await subscribe(c.warden, { planId: c.plan.id, studentId: c.s1.id, from: '2026-03-01', diet: 'jain' })
  // 3,000 a month over a 146-day term; 91 of its 146 days remain from 1 March.
  const monthly = 300_000
  const termFee = Math.round((monthly * 146) / 30.4375)
  const first = await charges(c.id)
  assert.equal(first.length, 1)
  assert.equal(first[0]!.amount, Math.round((termFee * 91) / 146))
  assert.match(first[0]!.label, /^Mess Full board/)
  // A second subscription while one is open is refused, and nothing is charged twice.
  await assert.rejects(subscribe(c.warden, { planId: c.plan.id, studentId: c.s1.id, from: '2026-03-01' }), (e) => code(e) === 'already_subscribed')
  assert.equal((await charges(c.id)).length, 1)

  await endSubscription(c.warden, { studentId: c.s1.id, on: '2026-04-01' })
  const live = (await charges(c.id)).filter((r) => !r.cancelled_at)
  assert.equal(live.length, 1)
  // Cut to the 31 nights used, from the fee it was raised at: a paisa of rounding is allowed.
  assert.ok(Math.abs(live[0]!.amount - Math.round((termFee * 31) / 146)) <= 2)
  void sub
})

test('a student subscribes themself, today, and only if they hold a bed', async () => {
  const c = await campus()
  const outsider = (await authDb.insert(users).values({ email: `o@${SLUG}x.test`, institutionId: c.id, role: 'student', name: 'Out' }).returning({ id: users.id }))[0]!
  await assert.rejects(subscribe({ ...c.s1, id: outsider.id }, { planId: c.plan.id }), (e) => code(e) === 'not_housed')
  const mine = await subscribe(c.s2, { planId: c.plan.id })
  assert.equal(mine.studentId, c.s2.id)
  const view = await myMess(c.s2)
  assert.equal(view.subscription?.planName, 'Full board')
  assert.equal(view.subscription?.diet, 'veg')
})

test('expected diners are the subscribed residents who are not on leave', async () => {
  const c = await campus()
  const snacks = await createPlan(c.admin, { messId: c.mess.id, name: 'No snacks', monthlyFee: '2500', meals: ['breakfast', 'lunch', 'dinner'] })
  await subscribe(c.warden, { planId: c.plan.id, studentId: c.s1.id, from: '2026-03-01', diet: 'veg' })
  await subscribe(c.warden, { planId: c.plan.id, studentId: c.s2.id, from: '2026-03-01', diet: 'non_veg' })
  await subscribe(c.warden, { planId: snacks.id, studentId: c.s3.id, from: '2026-03-01', diet: 'jain' })
  await grantLeave(c.warden, { studentId: c.s2.id, fromOn: '2026-04-10', toOn: '2026-04-12', reason: 'Home for the weekend' })

  const busy = await mealCounts(c.warden, { date: '2026-04-09' })
  const lunch = busy.meals.find((m) => m.meal === 'lunch')!
  assert.deepEqual([lunch.expected, lunch.byDiet.veg, lunch.byDiet.non_veg, lunch.byDiet.jain], [3, 1, 1, 1])
  assert.equal(busy.meals.find((m) => m.meal === 'snacks')!.expected, 2)

  const away = await mealCounts(c.warden, { date: '2026-04-11' })
  const lunchAway = away.meals.find((m) => m.meal === 'lunch')!
  assert.deepEqual([lunchAway.expected, lunchAway.onLeave], [2, 1])
  await assert.rejects(mealCounts(c.s1, { date: '2026-04-09' }), (e) => status(e) === 403)
})

test('a rebate is asked by the student and decided by the warden; the amount is recorded and nothing is posted', async () => {
  const c = await campus()
  await subscribe(c.warden, { planId: c.plan.id, studentId: c.s1.id, from: '2026-03-01' })
  const before = (await charges(c.id)).length
  const r = await requestRebate(c.s1, { fromOn: '2026-04-10', toOn: '2026-04-19', reason: 'Home for the festival' })
  assert.equal(r.status, 'requested')
  // Ten days overlap the open request.
  await assert.rejects(requestRebate(c.s1, { fromOn: '2026-04-15', toOn: '2026-04-16', reason: 'Home again' }), (e) => code(e) === 'rebate_overlaps')
  await assert.rejects(decideRebate(c.s1, { rebateId: r.id, decision: 'approved' }), (e) => status(e) === 403)
  await assert.rejects(decideRebate(c.warden, { rebateId: r.id, decision: 'refused' }), (e) => code(e) === 'reason_needed')

  const done = await decideRebate(c.warden, { rebateId: r.id, decision: 'approved' })
  assert.equal(done.status, 'approved')
  assert.equal(done.amountPaise, 100_000) // 3,000 a month, ten of thirty days
  assert.equal(done.posted, false)
  assert.equal((await charges(c.id)).length, before)
  await assert.rejects(decideRebate(c.warden, { rebateId: r.id, decision: 'approved' }), (e) => code(e) === 'already_decided')

  const mine = await listRebates(c.s1)
  assert.equal(mine.length, 1)
  assert.equal(mine[0]!.amountPaise, 100_000)
  const audited = (await withTenant(c.id, (tx) => tx.execute(sql`select action from audit_log where action = 'hostel.mess_rebate_decided'`))).rows
  assert.equal(audited.length, 1)
})

test('a rebate needs a subscription that covers the days', async () => {
  const c = await campus()
  await assert.rejects(requestRebate(c.s1, { fromOn: '2026-04-10', toOn: '2026-04-12', reason: 'Home for the weekend' }), (e) => code(e) === 'not_subscribed')
  await subscribe(c.warden, { planId: c.plan.id, studentId: c.s1.id, from: '2026-04-11' })
  await assert.rejects(requestRebate(c.s1, { fromOn: '2026-04-10', toOn: '2026-04-12', reason: 'Home for the weekend' }), (e) => code(e) === 'not_subscribed')
})

test('a meal is rated once a day, one to five, and a second rating replaces the first', async () => {
  const c = await campus()
  await assert.rejects(rate(c.s1, { meal: 'lunch', stars: 4 }), (e) => code(e) === 'not_subscribed')
  await subscribe(c.warden, { planId: c.plan.id, studentId: c.s1.id, from: '2026-03-01' })
  await subscribe(c.warden, { planId: c.plan.id, studentId: c.s2.id, from: '2026-03-01' })
  await assert.rejects(rate(c.s1, { meal: 'lunch', stars: 6 }))
  await assert.rejects(rate(c.s1, { meal: 'lunch', stars: 0 }))
  await rate(c.s1, { meal: 'lunch', stars: 2, comment: 'Cold' })
  await rate(c.s1, { meal: 'lunch', stars: 4, comment: 'Better today' })
  await rate(c.s2, { meal: 'lunch', stars: 5 })
  await rate(c.s1, { meal: 'dinner', stars: 3 })

  const s = await ratingSummary(c.warden, {})
  const lunch = s.meals.find((m) => m.meal === 'lunch')!
  assert.equal(lunch.count, 2)
  assert.equal(lunch.average, 4.5)
  assert.deepEqual(s.recent.map((r) => r.comment).filter(Boolean), ['Better today'])
  await assert.rejects(ratingSummary(c.s1, {}), (e) => status(e) === 403)
})

test('another institution sees none of it', async () => {
  const a = await campus()
  const b = await campus()
  await subscribe(a.warden, { planId: a.plan.id, studentId: a.s1.id, from: '2026-03-01' })
  const rows = (await withTenant(b.id, (tx) => tx.execute(sql`select
    (select count(*) from hostel_mess_subscriptions)::int as subs, (select count(*) from hostel_messes)::int as messes`))).rows as { subs: number; messes: number }[]
  assert.deepEqual([rows[0]!.subs, rows[0]!.messes], [0, 1])
  const own = await withTenant(a.id, (tx) => tx.execute(sql`select count(*)::int as n from hostel_mess_subscriptions`))
  assert.equal((own.rows[0] as { n: number }).n, 1)
})

test('erasing a student blanks their rating comments and rebate reasons', async () => {
  const c = await campus()
  await subscribe(c.warden, { planId: c.plan.id, studentId: c.s1.id, from: '2026-03-01' })
  await rate(c.s1, { meal: 'lunch', stars: 2, comment: 'Found a hair in it' })
  const r = await requestRebate(c.s1, { fromOn: '2026-04-10', toOn: '2026-04-12', reason: 'Medical: dengue' })
  await authDb.execute(sql`select dpdp_subject.erase_hostel(${c.s1.id})`)
  const left = (await withTenant(c.id, (tx) =>
    tx.execute(sql`select (select comment from hostel_mess_ratings where student_id = ${c.s1.id}) as comment,
                          (select reason from hostel_mess_rebates where id = ${r.id}) as reason`))).rows[0] as { comment: string | null; reason: string }
  assert.equal(left.comment, null)
  assert.equal(left.reason, '[erased]')
})

test('billing a term charges each subscription once and repeating it charges nothing more', async () => {
  const c = await campus()
  await subscribe(c.warden, { planId: c.plan.id, studentId: c.s1.id, from: '2026-03-01' })
  await subscribe(c.warden, { planId: c.plan.id, studentId: c.s2.id, from: '2026-01-05' })
  const termId = ((await withTenant(c.id, (tx) => tx.execute(sql`select id from academic_terms`))).rows[0] as { id: string }).id
  await assert.rejects(chargeMessTerm(c.warden, { termId }), (e) => status(e) === 403)
  // The first resident's charge is cancelled, as if they had been subscribed before fees was set up.
  await withTenant(c.id, (tx) =>
    tx.execute(sql`update fee_student_charges set cancelled_at = now(), cancel_reason = 'test reset' where student_id = ${c.s1.id}`),
  )
  const first = await chargeMessTerm(c.admin, { termId })
  assert.deepEqual([first.charged, first.alreadyCharged], [1, 1])
  const again = await chargeMessTerm(c.admin, { termId })
  assert.deepEqual([again.charged, again.alreadyCharged], [0, 2])
  assert.equal((await charges(c.id)).filter((r) => !r.cancelled_at).length, 2)
})

test('the retention purge drops ratings older than a year and keeps recent ones', async () => {
  const c = await campus()
  await subscribe(c.warden, { planId: c.plan.id, studentId: c.s1.id, from: '2026-03-01' })
  await rate(c.s1, { meal: 'lunch', stars: 4 })
  await authDb.execute(sql`
    insert into hostel_mess_ratings (institution_id, student_id, mess_id, on_date, meal, stars)
    values (${c.id}, ${c.s1.id}, ${c.mess.id}, current_date - 400, 'dinner', 2)`)
  const r = (await authDb.execute(sql`select dpdp_retention.purge_hostel(${c.id}::uuid) as r`)).rows[0] as { r: Record<string, number> }
  assert.equal(r.r.hostel_mess_ratings, 1)
  const left = (await withTenant(c.id, (tx) => tx.execute(sql`select meal from hostel_mess_ratings`))).rows as { meal: string }[]
  assert.deepEqual(left.map((x) => x.meal), ['lunch'])
})

test('a warden whose scope is another block cannot subscribe, decide a rebate or count these residents (P2-22b scope)', async () => {
  const c = await campus()
  const other = (await authDb.insert(users).values({ email: `w2@${SLUG}${n}.test`, institutionId: c.id, role: 'hostel_staff', name: 'Other Warden' }).returning({ id: users.id }))[0]!
  const w2: Actor = { id: other.id, email: `w2@${SLUG}${n}.test`, role: 'hostel_staff', institutionId: c.id }
  const far = await createBlock(c.warden, { code: 'b', name: 'B Block' })
  await addScope(c.admin, { userId: other.id, level: 'block', blockId: far.id })
  await assert.rejects(subscribe(w2, { planId: c.plan.id, studentId: c.s1.id, from: '2026-03-01' }), (e) => code(e) === 'out_of_scope')
  await subscribe(c.warden, { planId: c.plan.id, studentId: c.s1.id, from: '2026-03-01' })
  const r = await requestRebate(c.s1, { fromOn: '2026-04-10', toOn: '2026-04-12', reason: 'Home for the weekend' })
  await assert.rejects(decideRebate(w2, { rebateId: r.id, decision: 'approved' }), (e) => code(e) === 'out_of_scope')
  assert.equal((await listRebates(w2)).length, 0)
  assert.equal((await mealCounts(w2, { date: '2026-04-09' })).meals[1]!.expected, 0)
})

test('plans of one student cannot overlap, however the dates were reached (NEW-360)', async () => {
  const c = await campus()
  await subscribe(c.warden, { planId: c.plan.id, studentId: c.s1.id, from: '2026-03-01' })
  await endSubscription(c.warden, { studentId: c.s1.id, on: '2026-04-01' })
  // Backdated into the plan that was ended: refused, and nothing is charged twice.
  await assert.rejects(subscribe(c.warden, { planId: c.plan.id, studentId: c.s1.id, from: '2026-02-01' }), (e) => code(e) === 'overlaps')
  await subscribe(c.warden, { planId: c.plan.id, studentId: c.s1.id, from: '2026-04-01' })
  assert.equal((await charges(c.id)).filter((r) => !r.cancelled_at).length, 2)
  // The database refuses it too, whatever path wrote the row.
  await assert.rejects(
    withTenant(c.id, (tx) =>
      tx.execute(sql`insert into hostel_mess_subscriptions (institution_id, student_id, plan_id, from_on, to_on)
                     values (${c.id}, ${c.s1.id}, ${c.plan.id}, '2026-03-10', '2026-03-20')`),
    ),
    (e) => (e as { cause?: { constraint?: string } }).cause?.constraint === 'hostel_mess_subs_no_overlap',
  )
})

test('a plan cannot be ended on a day that has not come (NEW-360)', async () => {
  const c = await campus()
  await subscribe(c.warden, { planId: c.plan.id, studentId: c.s1.id, from: '2026-03-01' })
  await assert.rejects(endSubscription(c.warden, { studentId: c.s1.id, on: '2099-01-01' }), (e) => code(e) === 'bad_date')
})

test('vacating the last bed ends the mess plan, and a later term is not billed to the leaver (NEW-361)', async () => {
  const c = await campus()
  await subscribe(c.warden, { planId: c.plan.id, studentId: c.s1.id, from: '2026-03-01' })
  await subscribe(c.warden, { planId: c.plan.id, studentId: c.s2.id, from: '2026-03-01' })
  const bed = ((await withTenant(c.id, (tx) => tx.execute(sql`select id from hostel_allocations where student_id = ${c.s1.id}`))).rows[0] as { id: string }).id
  await vacate(c.warden, { allocationId: bed, vacatedOn: '2026-04-01', reason: 'left the hostel' })
  const subs = (await withTenant(c.id, (tx) =>
    tx.execute(sql`select student_id, to_on::text as to_on from hostel_mess_subscriptions order by created_at`))).rows as { student_id: string; to_on: string | null }[]
  assert.equal(subs.find((r) => r.student_id === c.s1.id)!.to_on, '2026-04-01')
  assert.equal(subs.find((r) => r.student_id === c.s2.id)!.to_on, null)
  // The charge shrank to the days used.
  const mine = (await charges(c.id)).filter((r) => !r.cancelled_at && r.label.includes('T1'))
  assert.ok(mine.some((r) => /31 of 146/.test(r.label)))

  // A second term: the resident still housed is billed, the leaver is not.
  const t2 = ((await withTenant(c.id, (tx) => tx.execute(sql`
    insert into academic_terms (institution_id, code, name, starts_on, ends_on) values (${c.id}, 'T2', 'Sem 2', '2026-07-01', '2026-11-30') returning id`))).rows[0] as { id: string }).id
  await withTenant(c.id, (tx) => tx.execute(sql`update hostel_mess_subscriptions set to_on = null where student_id = ${c.s1.id}`))
  const r = await chargeMessTerm(c.admin, { termId: t2 })
  assert.equal(r.charged, 1, 'only the resident who still holds a bed')
})

test('a room change keeps the mess plan: the resident is moved, not leaving (NEW-361)', async () => {
  const c = await campus()
  await subscribe(c.warden, { planId: c.plan.id, studentId: c.s1.id, from: '2026-03-01' })
  const spare = (await addRooms(c.warden, { blockId: c.blockId, numbers: ['102'], floor: 1, capacity: 2 }))[0]!
  const req = await requestRoom(c.s1, { kind: 'change', reason: 'Too noisy near the stairs', preferredRoomId: spare.id })
  await decideRoomRequest(c.warden, { requestId: req.id, decision: 'approved' })
  const open = (await withTenant(c.id, (tx) => tx.execute(sql`select count(*)::int as n from hostel_mess_subscriptions where student_id = ${c.s1.id} and to_on is null`))).rows[0] as { n: number }
  assert.equal(open.n, 1)
})
