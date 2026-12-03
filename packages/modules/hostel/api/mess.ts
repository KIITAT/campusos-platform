import { sql } from 'drizzle-orm'
import * as z from 'zod'
import { audit, withTenant } from '@campusos/db'
import { formatPaise, parseRupeesToPaise } from '@campusos/money'
import {
  cancelChargeForSourceWithin,
  chargeStayWithin,
  chargeStudentWithin,
  creditChargeWithin,
  endStayWithin,
  localToday,
  lockTermIssue,
  stayDays,
  termOnWithin,
  type Stay,
  type TermSpan,
} from '@campusos/module-fees/api'
import { notify } from '@campusos/module-notices/api'
import { DIETS, MEALS } from '../schema'
import { chargeTermSchema } from './schemas'
import { assertStudentInScope, requireScope, studentSql } from './scope'
import { HostelError, feesOn, requireAdmin, requireWarden, tenantOf, type Actor, type Tx } from './operations'

/**
 * The mess (P2-22e): kitchens, a weekly menu with diet tags, meal plans charged
 * through the student's fee account like a bed, a count of who is expected at
 * each meal, rebates for days away and ratings. The mess manager is the warden's
 * desk (hostel_staff); no new role (D1371).
 */

const MODULE = 'hostel'
const meal = z.enum(MEALS)
const diet = z.enum(DIETS)
const day = z.iso.date()
const blank = <T extends z.ZodType>(s: T) => z.preprocess((v) => (v === '' || v === null ? undefined : v), s.optional())

export const createMessSchema = z.object({ name: z.string().trim().min(2).max(80), blockId: blank(z.uuid()) }).meta({ id: 'HostelMessCreate' })

export const setMenuSlotSchema = z
  .object({
    messId: z.uuid(),
    weekday: z.coerce.number().int().min(1).max(7),
    meal,
    diet,
    /** Empty clears the slot. */
    items: z.string().trim().max(300).refine((v) => v.length === 0 || v.length >= 2, 'at least two characters, or empty to clear'),
  })
  .meta({ id: 'HostelMessMenuSlot' })

export const createPlanSchema = z
  .object({
    messId: z.uuid(),
    name: z.string().trim().min(2).max(60),
    /** Rupees, as typed: "3,000" or "3000.00". */
    monthlyFee: z.string().trim().min(1),
    meals: z.array(meal).min(1).max(4).default([...MEALS]),
  })
  .meta({ id: 'HostelMessPlanCreate' })

export const subscribeSchema = z
  .object({
    planId: z.uuid(),
    /** A warden names the resident; a student always means themself. */
    studentId: blank(z.string().min(1)),
    diet: z.preprocess((v) => (v === '' ? undefined : v), diet.default('veg')),
    /** A warden may backdate; for a student the plan starts today. */
    from: blank(day),
  })
  .meta({ id: 'HostelMessSubscribe' })

export const endSubscriptionSchema = z
  .object({ studentId: blank(z.string().min(1)), on: blank(day) })
  .meta({ id: 'HostelMessSubscriptionEnd' })

export const rateSchema = z
  .object({
    meal,
    stars: z.coerce.number().int().min(1).max(5),
    comment: blank(z.string().trim().max(300)),
    date: blank(day),
  })
  .meta({ id: 'HostelMessRate' })

export const requestRebateSchema = z
  .object({ fromOn: day, toOn: day, reason: z.string().trim().min(5).max(300) })
  .refine((d) => d.toOn >= d.fromOn && (Date.parse(d.toOn) - Date.parse(d.fromOn)) / 86_400_000 < 31, {
    message: 'a rebate covers at most 31 days, and ends on or after it starts',
    path: ['toOn'],
  })
  .meta({ id: 'HostelMessRebateRequest' })

export const decideRebateSchema = z
  .object({ rebateId: z.uuid(), decision: z.enum(['approved', 'refused']), note: blank(z.string().trim().max(300)) })
  .meta({ id: 'HostelMessRebateDecide' })

export const postRebateSchema = z.object({ rebateId: z.uuid() }).meta({ id: 'HostelMessRebatePost' })

const MEAL_LABEL: Record<(typeof MEALS)[number], string> = { breakfast: 'Breakfast', lunch: 'Lunch', snacks: 'Snacks', dinner: 'Dinner' }
export const mealLabel = (m: string) => MEAL_LABEL[m as keyof typeof MEAL_LABEL] ?? m

// --- kitchens, menus, plans ------------------------------------------------

export async function createMess(actor: Actor, input: unknown) {
  const tenant = requireWarden(actor)
  const d = createMessSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    if (d.blockId && (await tx.execute(sql`select 1 from hostel_blocks where id = ${d.blockId}`)).rows.length === 0) {
      throw new HostelError(404, 'no_such_block', 'no such block')
    }
    const [row] = (await tx.execute(sql`
      insert into hostel_messes (institution_id, block_id, name) values (${tenant}, ${d.blockId ?? null}, ${d.name})
      on conflict do nothing returning id, name, block_id as "blockId"`)).rows as { id: string; name: string; blockId: string | null }[]
    if (!row) throw new HostelError(409, 'exists', 'a mess with that name exists')
    return row
  })
}

export async function listMesses(actor: Actor) {
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) =>
    (await tx.execute(sql`
      select m.id, m.name, m.block_id as "blockId", b.code as "blockCode"
        from hostel_messes m left join hostel_blocks b on b.id = m.block_id order by m.name`)).rows as { id: string; name: string; blockId: string | null; blockCode: string | null }[],
  )
}

export async function createPlan(actor: Actor, input: unknown) {
  const tenant = requireAdmin(actor)
  const d = createPlanSchema.parse(input)
  const fee = parseRupeesToPaise(d.monthlyFee)
  if (fee === null || fee <= 0) throw new HostelError(400, 'bad_amount', 'enter the monthly fee in rupees, more than nothing')
  return withTenant(tenant, async (tx) => {
    if ((await tx.execute(sql`select 1 from hostel_messes where id = ${d.messId}`)).rows.length === 0) throw new HostelError(404, 'no_such_mess', 'no such mess')
    const [row] = (await tx.execute(sql`
      insert into hostel_mess_plans (institution_id, mess_id, name, monthly_fee_paise, meals, created_by)
      values (${tenant}, ${d.messId}, ${d.name}, ${fee}, ${sql.raw(`ARRAY[${d.meals.map((m) => `'${m}'`).join(',')}]::text[]`)}, ${actor.id})
      on conflict do nothing
      returning id, mess_id as "messId", name, monthly_fee_paise::int as "monthlyFeePaise", meals`)).rows as { id: string }[]
    if (!row) throw new HostelError(409, 'exists', 'that mess already has a plan with that name')
    await audit(tx, {
      institutionId: tenant,
      actorId: actor.id,
      actorEmail: actor.email ?? null,
      moduleId: MODULE,
      action: 'hostel.mess_plan_created',
      entity: 'hostel_mess_plans',
      entityId: row.id,
      reason: 'mess plan created',
      detail: { name: d.name, monthlyFeePaise: fee, meals: d.meals },
    })
    return row
  })
}

export async function listPlans(actor: Actor) {
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) =>
    (
      await tx.execute(sql`
        select p.id, p.mess_id as "messId", m.name as "messName", p.name, p.monthly_fee_paise::int as "monthlyFeePaise", p.meals
          from hostel_mess_plans p join hostel_messes m on m.id = p.mess_id order by m.name, p.monthly_fee_paise`)
    ).rows.map((r) => ({ ...(r as object), fee: formatPaise(Number((r as { monthlyFeePaise: number }).monthlyFeePaise)) })) as {
      id: string; messId: string; messName: string; name: string; monthlyFeePaise: number; meals: string[]; fee: string
    }[],
  )
}

/** One slot of the weekly menu, replaced if it was there; empty items clear it. */
export async function setMenuSlot(actor: Actor, input: unknown) {
  const tenant = requireWarden(actor)
  const d = setMenuSlotSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    if ((await tx.execute(sql`select 1 from hostel_messes where id = ${d.messId}`)).rows.length === 0) throw new HostelError(404, 'no_such_mess', 'no such mess')
    if (d.items === '') {
      await tx.execute(sql`delete from hostel_mess_menu where mess_id = ${d.messId} and weekday = ${d.weekday} and meal = ${d.meal} and diet = ${d.diet}`)
      return { cleared: true }
    }
    await tx.execute(sql`
      insert into hostel_mess_menu (institution_id, mess_id, weekday, meal, diet, items, updated_by)
      values (${tenant}, ${d.messId}, ${d.weekday}, ${d.meal}, ${d.diet}, ${d.items}, ${actor.id})
      on conflict (mess_id, weekday, meal, diet) do update set items = excluded.items, updated_by = excluded.updated_by, updated_at = now()`)
    return { cleared: false }
  })
}

/** The weekly menu of one mess: the named one, else the resident's own, else the first. */
export async function weekMenu(actor: Actor, q: { messId?: string | undefined } = {}) {
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) => {
    let messId = q.messId ?? null
    if (!messId && actor.role === 'student') {
      const [own] = (await tx.execute(sql`
        select p.mess_id from hostel_mess_subscriptions s join hostel_mess_plans p on p.id = s.plan_id
         where s.student_id = ${actor.id} and s.to_on is null`)).rows as { mess_id: string }[]
      messId = own?.mess_id ?? null
    }
    const [mess] = (await tx.execute(sql`select id, name from hostel_messes where ${messId ? sql`id = ${messId}` : sql`true`} order by name limit 1`)).rows as { id: string; name: string }[]
    if (!mess) return { messId: null as string | null, messName: null as string | null, days: [] as MenuDay[] }
    const lines = (await tx.execute(sql`
      select weekday, meal, diet, items from hostel_mess_menu where mess_id = ${mess.id}`)).rows as { weekday: number; meal: string; diet: string; items: string }[]
    const days: MenuDay[] = [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({
      weekday,
      meals: MEALS.map((m) => ({
        meal: m,
        items: DIETS.flatMap((dt) => lines.filter((l) => l.weekday === weekday && l.meal === m && l.diet === dt).map((l) => ({ diet: dt, items: l.items }))),
      })),
    }))
    return { messId: mess.id, messName: mess.name, days }
  })
}
export interface MenuDay {
  weekday: number
  meals: { meal: (typeof MEALS)[number]; items: { diet: (typeof DIETS)[number]; items: string }[] }[]
}
export const WEEKDAYS = ['', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']

// --- subscriptions, charged through Fees ------------------------------------

/** What the plan costs for a whole term: the monthly fee over the term's days (30.4375 days a month). */
const termFeeOf = (monthlyPaise: number, term: TermSpan) => Math.round((monthlyPaise * stayDays(term, term.startsOn, null).termDays) / 30.4375)

const stayOfSub = (s: { id: string; studentId: string; planName: string; fromOn: string; toOn: string | null }, termFeePaise: number): Stay => ({
  sourceModule: MODULE,
  stayId: s.id,
  studentId: s.studentId,
  label: `Mess ${s.planName}`,
  termFeePaise,
  from: s.fromOn,
  until: s.toOn,
})

const lockStudent = (tx: Tx, studentId: string) => tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${'hostel.mess:' + studentId}, 0))`)

/** A resident takes a plan. The fee lands in the same transaction, as a bed's does (D1372). */
export async function subscribe(actor: Actor, input: unknown) {
  const tenant = tenantOf(actor)
  const own = actor.role === 'student'
  if (!own) requireWarden(actor)
  const d = subscribeSchema.parse(input)
  const studentId = own ? actor.id : d.studentId
  if (!studentId) throw new HostelError(400, 'student_required', 'name the resident')
  const billed = await feesOn(tenant)

  return withTenant(tenant, async (tx) => {
    const [plan] = (await tx.execute(sql`select id, name, monthly_fee_paise::int as fee from hostel_mess_plans where id = ${d.planId}`)).rows as { id: string; name: string; fee: number }[]
    if (!plan) throw new HostelError(404, 'no_such_plan', 'no such plan')
    // Scope first: an out-of-scope warden learns nothing about whether an id is a housed student.
    if (!own) await assertStudentInScope(tx, tenant, actor, studentId)
    const [who] = (await tx.execute(sql`select role from users where id = ${studentId}`)).rows as { role: string }[]
    if (!who || who.role !== 'student') throw new HostelError(400, 'not_a_student', 'only students take a mess plan')
    if ((await tx.execute(sql`select 1 from hostel_allocations where student_id = ${studentId} and vacated_on is null`)).rows.length === 0) {
      throw new HostelError(400, 'not_housed', 'a mess plan is for residents with a bed')
    }
    await lockStudent(tx, studentId)
    if ((await tx.execute(sql`select 1 from hostel_mess_subscriptions where student_id = ${studentId} and to_on is null`)).rows.length > 0) {
      throw new HostelError(409, 'already_subscribed', 'that resident already has a mess plan; end it first')
    }
    const from = (own ? null : d.from) ?? (await localToday(tx, tenant))
    // A plan runs from the day asked for ever, so no earlier plan may reach past that day: the database refuses an overlap too (NEW-360).
    if ((await tx.execute(sql`
      select 1 from hostel_mess_subscriptions where student_id = ${studentId} and (to_on is null or to_on > ${from}::date)`)).rows.length > 0) {
      throw new HostelError(409, 'overlaps', 'that resident has a mess plan on or after that day; end it or choose another day')
    }
    const [sub] = (await tx.execute(sql`
      insert into hostel_mess_subscriptions (institution_id, student_id, plan_id, diet, from_on, created_by)
      values (${tenant}, ${studentId}, ${plan.id}, ${d.diet}, ${from}::date, ${actor.id})
      returning id, student_id as "studentId", plan_id as "planId", diet, from_on::text as "fromOn"`)).rows as { id: string; studentId: string; planId: string; diet: string; fromOn: string }[]
    const term = billed ? await termOnWithin(tx, from) : null
    if (term) await chargeStayWithin(tx, tenant, actor.id, stayOfSub({ ...sub!, planName: plan.name, toOn: null }, termFeeOf(plan.fee, term)), term.id)
    await audit(tx, {
      institutionId: tenant,
      actorId: actor.id,
      actorEmail: actor.email ?? null,
      moduleId: MODULE,
      action: 'hostel.mess_subscribed',
      entity: 'hostel_mess_subscriptions',
      entityId: sub!.id,
      reason: 'mess plan taken',
      detail: { studentId, planId: plan.id, from },
    })
    return sub!
  })
}

/** The plan ends. A charge not yet invoiced shrinks to the days used; an invoiced one stays and is named. */
export async function endSubscription(actor: Actor, input: unknown) {
  const tenant = tenantOf(actor)
  const own = actor.role === 'student'
  if (!own) requireWarden(actor)
  const d = endSubscriptionSchema.parse(input)
  const studentId = own ? actor.id : d.studentId
  if (!studentId) throw new HostelError(400, 'student_required', 'name the resident')
  const billed = await feesOn(tenant)

  return withTenant(tenant, async (tx) => {
    if (!own) await assertStudentInScope(tx, tenant, actor, studentId)
    const r = await endMessWithin(tx, tenant, actor, studentId, (own ? null : d.on) ?? null, billed, true)
    return {
      id: r!.id,
      endedOn: r!.endedOn,
      invoiced: r!.invoiced,
      notice: `Ended.${r!.invoiced.length ? ` Already invoiced for ${r!.invoiced.join(', ')}: those days stay billed; an administrator can credit them from Fees.` : ''}`,
    }
  })
}

/**
 * Ends a resident's open plan in the caller's transaction: the plan's Fees charge shrinks to the days used, and rebates
 * not yet posted are cancelled or cut at the end. `strict` is the resident's or warden's own request (a future day, a
 * missing plan and a date before the start are refused); the other is a bed being vacated (NEW-361), which ends whatever
 * plan there is and says nothing if there is none.
 */
export async function endMessWithin(tx: Tx, tenant: string, actor: Actor, studentId: string, wanted: string | null, billed: boolean, strict: boolean) {
  await lockStudent(tx, studentId)
  const [sub] = (await tx.execute(sql`
    select s.id, s.student_id as "studentId", s.from_on::text as "fromOn", p.name as "planName", p.monthly_fee_paise::int as fee
      from hostel_mess_subscriptions s join hostel_mess_plans p on p.id = s.plan_id
     where s.student_id = ${studentId} and s.to_on is null for update of s`)).rows as { id: string; studentId: string; fromOn: string; planName: string; fee: number }[]
  if (!sub) {
    if (strict) throw new HostelError(404, 'no_subscription', 'no open mess plan')
    return null
  }
  let on = wanted ?? (await localToday(tx, tenant))
  if (strict) {
    if (on < sub.fromOn) throw new HostelError(400, 'bad_date', 'a plan cannot end before it starts')
    if (on > (await localToday(tx, tenant))) throw new HostelError(400, 'bad_date', 'a plan cannot be ended on a day that has not come')
  } else if (on < sub.fromOn) on = sub.fromOn
  await tx.execute(sql`update hostel_mess_subscriptions set to_on = ${on}::date where id = ${sub.id}`)
  const invoiced = billed ? (await endStayWithin(tx, tenant, actor.id, { ...stayOfSub({ ...sub, toOn: on }, 0), until: on })).invoiced : []
  // After the charges are cut, so an approved rebate is worked out again against the charge as it now stands.
  await cutRebatesAt(tx, sub.id, sub.fee, on)
  await audit(tx, {
    institutionId: tenant,
    actorId: actor.id,
    actorEmail: actor.email ?? null,
    moduleId: MODULE,
    action: 'hostel.mess_ended',
    entity: 'hostel_mess_subscriptions',
    entityId: sub.id,
    reason: strict ? 'mess plan ended' : 'mess plan ended with the bed',
    detail: { studentId, on },
  })
  return { id: sub.id, endedOn: on, invoiced }
}

/** Rebates not yet posted that run past the plan's last day: cancelled when they start at or after it, cut to the day before when they straddle it (D1379 revised). */
async function cutRebatesAt(tx: Tx, subscriptionId: string, fee: number, end: string) {
  await tx.execute(sql`
    update hostel_mess_rebates set status = 'cancelled', amount_paise = null, decision_note = 'the mess plan ended on ' || ${end}
     where subscription_id = ${subscriptionId} and status in ('requested', 'approved') and posted_at is null and from_on >= ${end}::date`)
  const cut = (await tx.execute(sql`
    update hostel_mess_rebates set to_on = (${end}::date - 1)
     where subscription_id = ${subscriptionId} and status in ('requested', 'approved') and posted_at is null and to_on >= ${end}::date
    returning id, status, from_on::text as "fromOn", to_on::text as "toOn"`)).rows as { id: string; status: string; fromOn: string; toOn: string }[]
  for (const r of cut) {
    if (r.status !== 'approved') continue
    const est = await estimateRebate(tx, subscriptionId, fee, r.fromOn, r.toOn)
    await tx.execute(sql`update hostel_mess_rebates set amount_paise = ${est.total} where id = ${r.id}`)
  }
}

const dayNo = (d: string) => Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10))) / 86_400_000
/** The mess is charged at the monthly fee over 30.4375 days (D1372); a day of rebate is worth the same fraction. */
const dayRate = (monthlyPaise: number, days: number) => Math.round((monthlyPaise * days) / 30.4375)

/**
 * What a rebate is worth, term by term: the days it covers in the term, at the rate the charge was raised, and never more
 * than the live charge for that term less what has already been credited (NEW-362). A term with no live charge is worth
 * nothing: those days were never billed. Whole days (a half-day absence is not a rebate).
 */
async function estimateRebate(tx: Tx, subscriptionId: string, fee: number, from: string, to: string) {
  const termRows = (await tx.execute(sql`
    select t.id, t.code, t.starts_on::text as "startsOn", t.ends_on::text as "endsOn",
           c.id as "chargeId", c.amount_paise::int as "chargePaise", c.invoiced_at is not null as invoiced, c.label,
           coalesce((select sum(n.amount_paise) from fee_charge_credit_notes n where n.charge_id = c.id), 0)::int as credited
      from academic_terms t
      left join fee_student_charges c on c.source_module = 'hostel' and c.source_id = ${subscriptionId} || ':' || t.id::text and c.cancelled_at is null
     where t.starts_on <= ${to}::date and t.ends_on >= ${from}::date
     order by t.starts_on, t.id`)).rows as {
    id: string; code: string; startsOn: string; endsOn: string; chargeId: string | null; chargePaise: number | null; invoiced: boolean | null; label: string | null; credited: number
  }[]
  const terms = termRows.map((t) => {
    const days = Math.min(dayNo(to), dayNo(t.endsOn)) - Math.max(dayNo(from), dayNo(t.startsOn)) + 1
    const left = t.chargeId ? Math.max(0, t.chargePaise! - t.credited) : 0
    return { ...t, days, want: Math.min(dayRate(fee, days), left) }
  })
  return { terms, total: terms.reduce((a, t) => a + t.want, 0) }
}

/** The resident's own plan and what they may do with it. */
export async function myMess(actor: Actor) {
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) => {
    const [s] = (await tx.execute(sql`
      select s.id, s.diet, s.from_on::text as "fromOn", p.name as "planName", p.id as "planId", p.meals,
             p.monthly_fee_paise::int as fee, m.id as "messId", m.name as "messName"
        from hostel_mess_subscriptions s join hostel_mess_plans p on p.id = s.plan_id join hostel_messes m on m.id = p.mess_id
       where s.student_id = ${actor.id} and s.to_on is null`)).rows as {
      id: string; diet: string; fromOn: string; planName: string; planId: string; meals: string[]; fee: number; messId: string; messName: string
    }[]
    return { subscription: s ? { ...s, monthlyFee: formatPaise(s.fee) } : null }
  })
}

// --- the daily count --------------------------------------------------------

/** Expected diners at each meal on a day: residents on a plan that includes it, less those on leave or on an approved rebate. */
export async function mealCounts(actor: Actor, q: { date?: string | undefined } = {}) {
  const tenant = requireWarden(actor)
  const date = q.date ? day.parse(q.date) : undefined
  return withTenant(tenant, async (tx) => {
    const on = date ?? (await localToday(tx, tenant))
    const inScope = studentSql(await requireScope(tx, tenant, actor), sql.raw('s.student_id'))
    const rows = (await tx.execute(sql`
      select p.meals, s.diet,
             (exists (select 1 from hostel_leaves l where l.student_id = s.student_id and ${on}::date between l.from_on and l.to_on)
              or exists (select 1 from hostel_mess_rebates r where r.student_id = s.student_id and r.status = 'approved' and ${on}::date between r.from_on and r.to_on)) as away
        from hostel_mess_subscriptions s join hostel_mess_plans p on p.id = s.plan_id
       where s.from_on <= ${on}::date and (s.to_on is null or s.to_on > ${on}::date) and ${inScope}`)).rows as { meals: string[]; diet: string; away: boolean }[]
    return {
      date: on,
      meals: MEALS.map((m) => {
        const eating = rows.filter((r) => r.meals.includes(m))
        const here = eating.filter((r) => !r.away)
        return {
          meal: m,
          subscribed: eating.length,
          onLeave: eating.length - here.length,
          expected: here.length,
          byDiet: { veg: here.filter((r) => r.diet === 'veg').length, non_veg: here.filter((r) => r.diet === 'non_veg').length, jain: here.filter((r) => r.diet === 'jain').length },
        }
      }),
    }
  })
}

// --- ratings -----------------------------------------------------------------

/** A resident rates a meal they were on a plan for, up to a week back; a second rating replaces the first. */
export async function rate(actor: Actor, input: unknown) {
  const tenant = tenantOf(actor)
  if (actor.role !== 'student') throw new HostelError(403, 'forbidden', 'not permitted')
  const d = rateSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    const today = await localToday(tx, tenant)
    const on = d.date ?? today
    if (on > today || (Date.parse(today) - Date.parse(on)) / 86_400_000 > 7) throw new HostelError(400, 'bad_date', 'rate a meal from the last seven days')
    const [sub] = (await tx.execute(sql`
      select p.mess_id from hostel_mess_subscriptions s join hostel_mess_plans p on p.id = s.plan_id
       where s.student_id = ${actor.id} and s.from_on <= ${on}::date and (s.to_on is null or s.to_on > ${on}::date) and ${d.meal} = any(p.meals)`)).rows as { mess_id: string }[]
    if (!sub) throw new HostelError(400, 'not_subscribed', 'you were not on a plan that includes that meal that day')
    const [row] = (await tx.execute(sql`
      insert into hostel_mess_ratings (institution_id, student_id, mess_id, on_date, meal, stars, comment)
      values (${tenant}, ${actor.id}, ${sub.mess_id}, ${on}::date, ${d.meal}, ${d.stars}, ${d.comment ?? null})
      on conflict (student_id, on_date, meal) do update set stars = excluded.stars, comment = excluded.comment, mess_id = excluded.mess_id, updated_at = now()
      returning id, on_date::text as "onDate", meal, stars`)).rows as { id: string }[]
    return row!
  })
}

/** Averages by meal and the latest comments. The kitchen does not see who wrote them (D1375). */
export async function ratingSummary(actor: Actor, q: { days?: number | undefined } = {}) {
  const tenant = requireWarden(actor)
  const days = Math.min(Math.max(Number(q.days) || 30, 1), 365)
  return withTenant(tenant, async (tx) => {
    // The institution's day, not the session's (review note).
    const since = new Date(Date.parse(await localToday(tx, tenant)) - days * 86_400_000).toISOString().slice(0, 10)
    const per = (await tx.execute(sql`
      select meal, count(*)::int as count, round(avg(stars), 2)::float8 as average
        from hostel_mess_ratings where on_date >= ${since}::date group by meal`)).rows as { meal: string; count: number; average: number }[]
    const recent = (await tx.execute(sql`
      select on_date::text as "onDate", meal, stars, comment from hostel_mess_ratings
       where comment is not null and on_date >= ${since}::date order by updated_at desc limit 20`)).rows as { onDate: string; meal: string; stars: number; comment: string }[]
    return { days, meals: MEALS.map((m) => per.find((p) => p.meal === m) ?? { meal: m, count: 0, average: 0 }), recent }
  })
}

// --- rebates ----------------------------------------------------------------

/** A resident asks for money back for days away; only days on their plan count. */
export async function requestRebate(actor: Actor, input: unknown) {
  const tenant = tenantOf(actor)
  if (actor.role !== 'student') throw new HostelError(403, 'forbidden', 'not permitted')
  const d = requestRebateSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    await lockStudent(tx, actor.id)
    const [sub] = (await tx.execute(sql`
      select id from hostel_mess_subscriptions
       where student_id = ${actor.id} and from_on <= ${d.fromOn}::date and (to_on is null or to_on > ${d.toOn}::date)`)).rows as { id: string }[]
    if (!sub) throw new HostelError(400, 'not_subscribed', 'a rebate is for days you were on a mess plan')
    const clash = (await tx.execute(sql`
      select 1 from hostel_mess_rebates where student_id = ${actor.id} and status in ('requested', 'approved') and from_on <= ${d.toOn}::date and to_on >= ${d.fromOn}::date`)).rows
    if (clash.length > 0) throw new HostelError(409, 'rebate_overlaps', 'those days overlap another rebate request')
    const [row] = (await tx.execute(sql`
      insert into hostel_mess_rebates (institution_id, student_id, subscription_id, from_on, to_on, reason)
      values (${tenant}, ${actor.id}, ${sub.id}, ${d.fromOn}::date, ${d.toOn}::date, ${d.reason})
      returning id, status, from_on::text as "fromOn", to_on::text as "toOn"`)).rows as { id: string; status: string }[]
    return row!
  })
}

/** Wardens: requests first, then the latest decided; a resident: their own. */
export async function listRebates(actor: Actor) {
  const tenant = tenantOf(actor)
  const own = actor.role === 'student'
  if (!own) requireWarden(actor)
  return withTenant(tenant, async (tx) => {
    const inScope = own ? sql`true` : studentSql(await requireScope(tx, tenant, actor), sql.raw('r.student_id'))
    return (await tx.execute(sql`
      select r.id, r.student_id as "studentId", u.name, r.from_on::text as "fromOn", r.to_on::text as "toOn", r.reason, r.status,
             r.amount_paise::int as "amountPaise", r.decision_note as "decisionNote", r.posted_at is not null as posted
        from hostel_mess_rebates r join users u on u.id = r.student_id
       where ${own ? sql`r.student_id = ${actor.id}` : inScope}
       order by (r.status = 'requested') desc, r.created_at desc limit 100`)).rows as {
      id: string; studentId: string; name: string | null; fromOn: string; toOn: string; reason: string; status: string; amountPaise: number | null; decisionNote: string | null; posted: boolean
    }[]
  })
}

/**
 * A warden approves or refuses. An approval works out what the rebate is worth against the charge as it stands (NEW-362)
 * and records it; the money moves when an administrator posts it (postRebate, D1376 revised).
 */
export async function decideRebate(actor: Actor, input: unknown) {
  const tenant = requireWarden(actor)
  const d = decideRebateSchema.parse(input)
  if (d.decision === 'refused' && (d.note ?? '').length < 5) throw new HostelError(400, 'reason_needed', 'say why, in at least five characters')
  return withTenant(tenant, async (tx) => {
    const [r] = (await tx.execute(sql`
      select r.id, r.student_id, r.status, r.subscription_id, r.from_on::text as from_on, r.to_on::text as to_on, p.monthly_fee_paise::int as fee
        from hostel_mess_rebates r join hostel_mess_subscriptions s on s.id = r.subscription_id join hostel_mess_plans p on p.id = s.plan_id
       where r.id = ${d.rebateId} for update of r`)).rows as { id: string; student_id: string; status: string; subscription_id: string; from_on: string; to_on: string; fee: number }[]
    if (!r) throw new HostelError(404, 'no_such_rebate', 'no such rebate request')
    await assertStudentInScope(tx, tenant, actor, r.student_id)
    if (r.status !== 'requested') throw new HostelError(409, 'already_decided', 'this request is already decided')
    const days = (Date.parse(r.to_on) - Date.parse(r.from_on)) / 86_400_000 + 1
    const amount = d.decision === 'approved' ? (await estimateRebate(tx, r.subscription_id, r.fee, r.from_on, r.to_on)).total : null
    await tx.execute(sql`
      update hostel_mess_rebates set status = ${d.decision}, amount_paise = ${amount}, decided_by = ${actor.id}, decided_at = now(), decision_note = ${d.note ?? null}
       where id = ${r.id}`)
    await notify(tx, tenant, {
      userIds: [r.student_id],
      moduleId: 'hostel',
      title: `Mess rebate ${d.decision}`,
      body: d.decision === 'approved' ? `Your mess rebate for ${r.from_on} to ${r.to_on} was approved: ${formatPaise(amount!)}.` : `Your mess rebate for ${r.from_on} to ${r.to_on} was refused.`,
      link: '/m/hostel/mess',
    })
    await audit(tx, {
      institutionId: tenant,
      actorId: actor.id,
      actorEmail: actor.email ?? null,
      moduleId: MODULE,
      action: 'hostel.mess_rebate_decided',
      entity: 'hostel_mess_rebates',
      entityId: r.id,
      reason: d.note ?? 'mess rebate approved',
      detail: { studentId: r.student_id, decision: d.decision, amountPaise: amount, days },
    })
    return {
      id: r.id,
      status: d.decision,
      amountPaise: amount,
      posted: false,
      notice: d.decision === 'approved' ? `Approved: ${formatPaise(amount!)}, for whole days. An administrator posts it to Fees.` : 'Refused.',
    }
  })
}

type Posting = { termId: string; termCode: string; kind: 'shrunk' | 'credited'; amountPaise: number; creditNoteId?: string }

/**
 * An administrator posts an approved rebate to Fees. Per term the amount is worked out again from the live charge: an
 * uninvoiced charge is shrunk (cancelled and raised again for less), an invoiced one is credited through the same
 * credit note an administrator would issue, with every check it carries. Once only: a second call is refused, and two
 * at once credit once (the rebate row is locked, and the note carries a source reference that is unique).
 */
export async function postRebate(actor: Actor, input: unknown) {
  const tenant = requireAdmin(actor)
  const d = postRebateSchema.parse(input)
  if (!(await feesOn(tenant))) throw new HostelError(409, 'fees_not_enabled', 'rebates are posted to the Fees module')
  return withTenant(tenant, async (tx) => {
    const [seen] = (await tx.execute(sql`select student_id from hostel_mess_rebates where id = ${d.rebateId}`)).rows as { student_id: string }[]
    if (!seen) throw new HostelError(404, 'no_such_rebate', 'no such rebate request')
    await lockStudent(tx, seen.student_id)
    const [r] = (await tx.execute(sql`
      select r.id, r.student_id, r.status, r.subscription_id, r.from_on::text as from_on, r.to_on::text as to_on, r.posted_at is not null as posted,
             p.monthly_fee_paise::int as fee
        from hostel_mess_rebates r join hostel_mess_subscriptions s on s.id = r.subscription_id join hostel_mess_plans p on p.id = s.plan_id
       where r.id = ${d.rebateId} for update of r`)).rows as {
      id: string; student_id: string; status: string; subscription_id: string; from_on: string; to_on: string; posted: boolean; fee: number
    }[]
    if (!r) throw new HostelError(404, 'no_such_rebate', 'no such rebate request')
    if (r.posted) throw new HostelError(409, 'already_posted', 'this rebate is already posted to Fees')
    if (r.status !== 'approved') throw new HostelError(409, 'not_approved', 'only an approved rebate is posted')
    // The terms it touches, locked as an invoice run and a stay's end lock them: the term lock first, then the hostel one.
    const touched = (await estimateRebate(tx, r.subscription_id, r.fee, r.from_on, r.to_on)).terms
    for (const t of [...touched].sort((x, y) => (x.id < y.id ? -1 : 1))) {
      await lockTermIssue(tx, t.id)
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${'hostel.charge:' + t.id}, 0))`)
    }
    const { terms } = await estimateRebate(tx, r.subscription_id, r.fee, r.from_on, r.to_on)
    const postings: Posting[] = []
    for (const t of terms) {
      if (t.want <= 0 || !t.chargeId) continue
      const reason = `Mess rebate for ${r.from_on} to ${r.to_on}`
      if (!t.invoiced) {
        const sourceId = `${r.subscription_id}:${t.id}`
        await cancelChargeForSourceWithin(tx, MODULE, sourceId, `mess rebate ${r.from_on} to ${r.to_on}`)
        // ponytail: a charge shrunk to nothing is not raised again, but a later chargeMessTerm would raise it whole; a rebate is at most 31 days, so only a one-month term can reach it.
        if (t.chargePaise! - t.want > 0) {
          await chargeStudentWithin(tx, tenant, actor.id, {
            studentId: r.student_id,
            termId: t.id,
            label: t.label!,
            amountPaise: t.chargePaise! - t.want,
            sourceModule: MODULE,
            sourceId,
          })
        }
        postings.push({ termId: t.id, termCode: t.code, kind: 'shrunk', amountPaise: t.want })
      } else {
        const note = await creditChargeWithin(tx, tenant, { ...actor, institutionId: tenant } as never, {
          chargeId: t.chargeId,
          amountPaise: t.want,
          reason,
          sourceRef: `mess-rebate:${r.id}:${t.id}`,
        })
        postings.push({ termId: t.id, termCode: t.code, kind: 'credited', amountPaise: t.want, creditNoteId: note.id })
      }
    }
    const total = postings.reduce((a, p) => a + p.amountPaise, 0)
    await tx.execute(sql`
      update hostel_mess_rebates set posted_at = now(), posted_by = ${actor.id}, amount_paise = ${total}, postings = ${JSON.stringify(postings)}::jsonb
       where id = ${r.id}`)
    await notify(tx, tenant, {
      userIds: [r.student_id],
      moduleId: 'hostel',
      title: 'Mess rebate posted',
      body: `Your mess rebate for ${r.from_on} to ${r.to_on} was posted to your fee account: ${formatPaise(total)}.`,
      link: '/m/hostel/mess',
    })
    await audit(tx, {
      institutionId: tenant,
      actorId: actor.id,
      actorEmail: actor.email ?? null,
      moduleId: MODULE,
      action: 'hostel.mess_rebate_posted',
      entity: 'hostel_mess_rebates',
      entityId: r.id,
      reason: 'mess rebate posted to Fees',
      detail: { studentId: r.student_id, amountPaise: total, postings },
    })
    return {
      id: r.id,
      posted: true as const,
      amountPaise: total,
      postings,
      notice: postings.length === 0 ? 'Nothing to post: none of those days had been charged.' : `Posted ${formatPaise(total)} to the student's fee account.`,
    }
  })
}

/**
 * Charge every mess subscription that covers a term and has no charge for it yet: residents who stayed on from last
 * term, and anyone subscribed before the term was set up. Safe to repeat; takes the same lock as the bed charges.
 */
export async function chargeMessTerm(actor: Actor, input: unknown) {
  const tenant = requireAdmin(actor)
  const d = chargeTermSchema.parse(input)
  if (!(await feesOn(tenant))) throw new HostelError(409, 'fees_not_enabled', 'mess charges need the Fees module')
  return withTenant(tenant, async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${'hostel.charge:' + d.termId}, 0))`)
    const [term] = (await tx.execute(sql`select id, code, starts_on::text as "startsOn", ends_on::text as "endsOn" from academic_terms where id = ${d.termId}`)).rows as unknown as TermSpan[]
    if (!term) throw new HostelError(404, 'no_such_term', 'no such term')
    const subs = (await tx.execute(sql`
      select s.id, s.student_id as "studentId", s.from_on::text as "fromOn", s.to_on::text as "toOn", p.name as "planName", p.monthly_fee_paise::int as fee
        from hostel_mess_subscriptions s join hostel_mess_plans p on p.id = s.plan_id
       where s.from_on <= ${term.endsOn}::date and (s.to_on is null or s.to_on > ${term.startsOn}::date)
         -- a resident with no bed in the term is not billed for the mess (NEW-361)
         and exists (select 1 from hostel_allocations a where a.student_id = s.student_id
                      and a.allocated_on <= ${term.endsOn}::date and (a.vacated_on is null or a.vacated_on > ${term.startsOn}::date))`)).rows as {
      id: string; studentId: string; fromOn: string; toOn: string | null; planName: string; fee: number
    }[]
    let charged = 0
    let alreadyCharged = 0
    let amountPaise = 0
    for (const s of subs) {
      const r = await chargeStayWithin(tx, tenant, actor.id, stayOfSub(s, termFeeOf(s.fee, term)), term.id)
      if (r?.existing) alreadyCharged++
      else if (r) {
        charged++
        amountPaise += r.amountPaise
      }
    }
    return {
      termCode: term.code,
      charged,
      alreadyCharged,
      amountPaise,
      notice: `Charged ${charged} residents ${formatPaise(amountPaise)} for the mess in ${term.code}. ${alreadyCharged} already had their charge. Billed on the next invoice.`,
    }
  })
}
