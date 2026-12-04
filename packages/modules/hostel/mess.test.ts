import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { like, sql } from 'drizzle-orm'
import * as academic from '@campusos/module-academic/api'
import { issueInvoices, receivableReport } from '@campusos/module-fees/api'
import { authDb, institutionModules, institutions, users, withTenant } from '@campusos/db'
import {
  addRooms, addScope, allocate, chargeMessTerm, postRebate, createBlock, decideRoomRequest, requestRoom, vacate, createMess, createPlan, decideRebate, endSubscription, grantLeave, listPlans,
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
  assert.equal(done.amountPaise, Math.round((300_000 * 10) / 30.4375)) // ten days at the rate the charge was raised
  assert.equal(done.posted, false)
  assert.equal((await charges(c.id)).length, before)
  await assert.rejects(decideRebate(c.warden, { rebateId: r.id, decision: 'approved' }), (e) => code(e) === 'already_decided')

  const mine = await listRebates(c.s1)
  assert.equal(mine.length, 1)
  assert.equal(mine[0]!.amountPaise, done.amountPaise)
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

// --- rebates posted to Fees (NEW-362, P1-03f) -----------------------------------------

const MONTHLY = 300_000
const TERM_FEE = Math.round((MONTHLY * 146) / 30.4375)
const CHARGE_FROM_MARCH = Math.round((TERM_FEE * 91) / 146)
/** A day of rebate is worth the monthly fee over 30.4375 days, the rate the charge was raised at. */
const days = (n: number) => Math.round((MONTHLY * n) / 30.4375)
const TEN_DAYS = days(10)

/** Residents declared to a programme, so the term can be invoiced. */
async function enrol(c: Awaited<ReturnType<typeof campus>>) {
  const dept = await academic.createDepartment(c.admin as never, { code: 'cse', name: 'CSE' })
  const program = await academic.createProgram(c.admin as never, { departmentId: dept.id, code: 'btech', name: 'BTech', level: 'undergraduate', durationTerms: 8 })
  const section = await academic.createSection(c.admin as never, { programId: program.id, label: 'a', admissionYear: 2026 })
  for (const s of [c.s1, c.s2, c.s3]) {
    await academic.addSectionMember(c.admin as never, { sectionId: section.id, userId: s.id })
    await academic.declareProgram(c.admin as never, { studentId: s.id, programId: program.id, declaredOn: '2025-07-01' })
  }
  return ((await withTenant(c.id, (tx) => tx.execute(sql`select id from academic_terms where code = 'T1'`))).rows[0] as { id: string }).id
}

const liveMess = async (id: string, like = 'Mess%') =>
  (
    await withTenant(id, (tx) =>
      tx.execute(sql`select amount_paise::int as amount, label, invoiced_at from fee_student_charges
                      where source_module = 'hostel' and label like ${like} and cancelled_at is null order by created_at`),
    )
  ).rows as { amount: number; label: string; invoiced_at: string | null }[]

async function approved(c: Awaited<ReturnType<typeof campus>>, fromOn = '2026-04-10', toOn = '2026-04-19') {
  const r = await requestRebate(c.s1, { fromOn, toOn, reason: 'Home for the festival' })
  return decideRebate(c.warden, { rebateId: r.id, decision: 'approved' })
}

test('the rebate is worked out from the charge it relieves, not from the plan (NEW-362)', async () => {
  const c = await campus()
  await subscribe(c.warden, { planId: c.plan.id, studentId: c.s1.id, from: '2026-03-01' })
  const done = await approved(c)
  assert.equal(done.amountPaise, TEN_DAYS)
  assert.equal(done.posted, false)
})

test("posting is an administrator's step, and only against an invoiced charge: before the invoice it is refused and nothing moves (NEW-365)", async () => {
  const c = await campus()
  const termId = await enrol(c)
  await subscribe(c.warden, { planId: c.plan.id, studentId: c.s1.id, from: '2026-03-01' })
  const done = await approved(c)
  await assert.rejects(postRebate(c.warden, { rebateId: done.id }), (e) => status(e) === 403)
  await assert.rejects(postRebate(c.admin, { rebateId: done.id }), (e) => status(e) === 409 && code(e) === 'term_not_invoiced')
  const live = await liveMess(c.id)
  assert.deepEqual([live.length, live[0]!.amount], [1, CHARGE_FROM_MARCH])
  const row = (await withTenant(c.id, (tx) => tx.execute(sql`select status, posted_at is not null as posted from hostel_mess_rebates`))).rows[0] as { status: string; posted: boolean }
  assert.deepEqual([row.status, row.posted], ['approved', false])
  // After the term is invoiced the same rebate posts, once.
  await issueInvoices(c.admin as never, { termId })
  const r = await postRebate(c.admin, { rebateId: done.id })
  assert.deepEqual(r.postings.map((p) => [p.kind, p.amountPaise]), [['credited', TEN_DAYS]])
  await assert.rejects(postRebate(c.admin, { rebateId: done.id }), (e) => code(e) === 'already_posted')
})

test('after posting, ending the plan does not re-prorate the credited charge, and billing the term again never raises it twice (NEW-365)', async () => {
  const c = await campus()
  const termId = await enrol(c)
  await subscribe(c.warden, { planId: c.plan.id, studentId: c.s1.id, from: '2026-03-01' })
  await issueInvoices(c.admin as never, { termId })
  const done = await approved(c, '2026-03-05', '2026-03-14')
  await postRebate(c.admin, { rebateId: done.id })
  await endSubscription(c.warden, { studentId: c.s1.id, on: '2026-04-01' })
  const live = await liveMess(c.id)
  assert.equal(live.length, 1)
  assert.equal(live[0]!.amount, CHARGE_FROM_MARCH, 'the invoiced charge is left as it was')
  const again = await chargeMessTerm(c.admin, { termId })
  assert.equal(again.charged, 0)
  const after = await liveMess(c.id)
  assert.deepEqual(after.map((x) => x.amount), [CHARGE_FROM_MARCH])
  const notes = (await withTenant(c.id, (tx) => tx.execute(sql`select amount_paise::int as amount from fee_charge_credit_notes`))).rows as { amount: number }[]
  assert.deepEqual(notes.map((n) => n.amount), [TEN_DAYS])
})

test('on an invoiced charge the rebate is a credit note and the books balance (NEW-362)', async () => {
  const c = await campus()
  const termId = await enrol(c)
  await subscribe(c.warden, { planId: c.plan.id, studentId: c.s1.id, from: '2026-03-01' })
  await issueInvoices(c.admin as never, { termId })
  assert.ok((await liveMess(c.id))[0]!.invoiced_at, 'the charge is on an invoice')
  const done = await approved(c)
  const r = await postRebate(c.admin, { rebateId: done.id })
  assert.deepEqual(r.postings.map((p) => [p.kind, p.amountPaise]), [['credited', TEN_DAYS]])
  const notes = (await withTenant(c.id, (tx) =>
    tx.execute(sql`select amount_paise::int as amount, source_ref from fee_charge_credit_notes`))).rows as { amount: number; source_ref: string }[]
  assert.equal(notes.length, 1)
  assert.equal(notes[0]!.amount, TEN_DAYS)
  assert.equal(notes[0]!.source_ref, `mess-rebate:${done.id}:${termId}`)
  // The charge itself is untouched; the student ledger and the control account agree.
  assert.equal((await liveMess(c.id))[0]!.amount, CHARGE_FROM_MARCH)
  const rec = await withTenant(c.id, (tx) => receivableReport(tx))
  assert.equal(rec.differencePaise, 0)
  assert.equal(rec.mismatchCount, 0)
  const lines = (await withTenant(c.id, (tx) =>
    tx.execute(sql`select sum(l.debit_paise)::int as d, sum(l.credit_paise)::int as c from finance_journal_lines l
                    join finance_journal_entries e on e.id = l.entry_id where e.source_ref like 'charge-credit:%'`))).rows[0] as { d: number; c: number }
  assert.deepEqual([lines.d, lines.c], [TEN_DAYS, TEN_DAYS])
})

test("a rebate across two terms posts one entry in each, at each charge's own rate (NEW-362)", async () => {
  const c = await campus()
  const t1 = await enrol(c)
  await subscribe(c.warden, { planId: c.plan.id, studentId: c.s1.id, from: '2026-03-01' })
  const t2 = ((await withTenant(c.id, (tx) => tx.execute(sql`
    insert into academic_terms (institution_id, code, name, starts_on, ends_on) values (${c.id}, 'T2', 'Sem 2', '2026-05-31', '2026-11-30') returning id`))).rows[0] as { id: string }).id
  await chargeMessTerm(c.admin, { termId: t2 })
  await issueInvoices(c.admin as never, { termId: t1 })
  await issueInvoices(c.admin as never, { termId: t2 })
  const before = await liveMess(c.id)
  assert.equal(before.length, 2)
  // 25 May to 3 June: six days in term one, four in term two.
  const done = await approved(c, '2026-05-25', '2026-06-03')
  const r = await postRebate(c.admin, { rebateId: done.id })
  assert.equal(r.postings.length, 2)
  const [one, two] = r.postings
  assert.equal(one!.amountPaise, days(6))
  const t2Charge = before.find((x) => x.label.includes('T2'))!
  assert.equal(two!.amountPaise, days(4))
  assert.ok(t2Charge.amount > days(4))
  assert.equal(r.amountPaise, one!.amountPaise + two!.amountPaise)
})

test('two postings of one rebate at once credit it once (NEW-362)', async () => {
  const c = await campus()
  const termId = await enrol(c)
  await subscribe(c.warden, { planId: c.plan.id, studentId: c.s1.id, from: '2026-03-01' })
  await issueInvoices(c.admin as never, { termId })
  const done = await approved(c)
  const res = await Promise.allSettled([postRebate(c.admin, { rebateId: done.id }), postRebate(c.admin, { rebateId: done.id })])
  assert.equal(res.filter((x) => x.status === 'fulfilled').length, 1)
  const notes = (await withTenant(c.id, (tx) => tx.execute(sql`select count(*)::int as n from fee_charge_credit_notes`))).rows[0] as { n: number }
  assert.equal(notes.n, 1)
})

test('ending a plan cancels or cuts the rebates not yet posted and leaves posted ones alone (NEW-362)', async () => {
  const c = await campus()
  const termId = await enrol(c)
  await subscribe(c.warden, { planId: c.plan.id, studentId: c.s1.id, from: '2026-03-01' })
  await issueInvoices(c.admin as never, { termId })
  const straddles = await approved(c, '2026-04-10', '2026-04-19')
  const beyond = await approved(c, '2026-04-22', '2026-04-25')
  const posted = await approved(c, '2026-03-05', '2026-03-07')
  await postRebate(c.admin, { rebateId: posted.id })
  await endSubscription(c.warden, { studentId: c.s1.id, on: '2026-04-15' })
  const rows = (await withTenant(c.id, (tx) =>
    tx.execute(sql`select id, status, to_on::text as to_on, posted_at is not null as posted from hostel_mess_rebates`))).rows as { id: string; status: string; to_on: string; posted: boolean }[]
  const by = (id: string) => rows.find((r) => r.id === id)!
  assert.deepEqual([by(straddles.id).status, by(straddles.id).to_on], ['approved', '2026-04-14'])
  assert.equal(by(beyond.id).status, 'cancelled')
  assert.deepEqual([by(posted.id).status, by(posted.id).posted], ['approved', true])
})
