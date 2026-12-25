import { sql } from 'drizzle-orm'
import * as z from 'zod'
import { ticked } from '@campusos/module-framework'
import { bump, fail, lockOrder, need, needAt, one, outletHint, run, writeAudit, type Actor, type Tx } from './core'
import { netOfLineDiscounts } from './discounts'

const version = z.coerce.number().int().min(1)
const optText = (max: number) => z.preprocess((v) => (v === '' ? undefined : v), z.string().trim().max(max).optional())

/** Digits only; a leading 91 or 0 is dropped when more than 10 digits remain; must be a 10-digit mobile (D1543). */
export function normalizePhone(input: string): string | null {
  let d = input.replace(/\D/g, '')
  if (d.length > 10 && d.startsWith('91')) d = d.slice(2)
  if (d.length > 10 && d.startsWith('0')) d = d.slice(1)
  if (d.length === 11 && d.startsWith('0')) d = d.slice(1)
  return /^[6-9][0-9]{9}$/.test(d) ? d : null
}

export const lookupSchema = z.object({ phone: z.string().trim().min(1).max(20), ...outletHint })
export const attachSchema = z.object({ orderId: z.uuid(), expectedVersion: version, phone: z.string().trim().min(1).max(20), name: optText(60), email: optText(254) }).meta({ id: 'PosAttachGuest' })
export const consentSchema = z.object({ guestId: z.uuid(), purpose: z.enum(['loyalty', 'marketing']), granted: z.preprocess(ticked, z.boolean()), ...outletHint }).meta({ id: 'PosGuestConsent' })
export const redeemSchema = z.object({ orderId: z.uuid(), expectedVersion: version, points: z.coerce.number().int().min(1).max(1_000_000) }).meta({ id: 'PosRedeem' })

export async function balanceOf(tx: Tx, guestId: string) {
  return Number((await one<{ b: number }>(tx, sql`select coalesce(sum(points), 0)::int as b from pos_loyalty_ledger where guest_id = ${guestId}`))!.b)
}

type GuestRow = { id: string; name: string | null; phone: string; loyaltyConsent: boolean; marketingConsent: boolean }
const GUEST = sql`id, name, phone_norm as phone, loyalty_consent as "loyaltyConsent", marketing_consent as "marketingConsent"`

export async function lookupGuest(actor: Actor, input: unknown) {
  return run(actor, lookupSchema, input, async (tx, d) => {
    await need(tx, actor, 'cashier', d.outletId)
    const phone = normalizePhone(d.phone)
    if (!phone) fail('bad_phone')
    const g = await one<GuestRow>(tx, sql`select ${GUEST} from pos_guests where phone_norm = ${phone}`)
    if (!g) return { guest: null }
    return { guest: { id: g.id, name: g.name, phoneLast4: g.phone.slice(-4), loyaltyConsent: g.loyaltyConsent, marketingConsent: g.marketingConsent, balancePoints: await balanceOf(tx, g.id) } }
  })
}

export async function attachGuest(actor: Actor, input: unknown) {
  return run(actor, attachSchema, input, async (tx, d, tenant) => {
    await needAt(tx, actor, 'cashier', 'pos_orders', d.orderId)
    const phone = normalizePhone(d.phone)
    if (!phone) fail('bad_phone')
    const o = await lockOrder(tx, d.orderId, d.expectedVersion)
    if (o.status !== 'open') fail('bad_state')
    const email = d.email ? d.email.toLowerCase() : null
    if (email && (!/^[^@\s]+@[^@\s]+$/.test(email) || email.length < 3)) fail('bad_state')
    let g = await one<{ id: string }>(tx, sql`select id from pos_guests where phone_norm = ${phone}`)
    if (!g) g = await one<{ id: string }>(tx, sql`insert into pos_guests (institution_id, phone_norm, name, email) values (${tenant}, ${phone}, ${d.name ?? null}, ${email}) returning id`)
    if (g!.id !== o.guestId && o.discountKind === 'loyalty') {
      await tx.execute(sql`update pos_orders set guest_id = ${g!.id}, discount_kind = null, discount_bp = 0, discount_amount_paise = 0, loyalty_points = 0 where id = ${d.orderId}`)
    } else {
      await tx.execute(sql`update pos_orders set guest_id = ${g!.id} where id = ${d.orderId}`)
    }
    return { id: d.orderId, guestId: g!.id, version: await bump(tx, d.orderId) }
  })
}

export async function recordConsent(actor: Actor, input: unknown) {
  return run(actor, consentSchema, input, async (tx, d) => {
    await need(tx, actor, 'cashier', d.outletId)
    const g = await one(tx, sql`select 1 as x from pos_guests where id = ${d.guestId} for update`)
    if (!g) fail('no_such_record')
    if (d.purpose === 'loyalty') await tx.execute(sql`update pos_guests set loyalty_consent = ${d.granted}, loyalty_consent_at = now(), loyalty_consent_by = ${actor.id} where id = ${d.guestId}`)
    else await tx.execute(sql`update pos_guests set marketing_consent = ${d.granted}, marketing_consent_at = now(), marketing_consent_by = ${actor.id} where id = ${d.guestId}`)
    await writeAudit(tx, actor, 'pos.guest_consent', 'pos_guests', d.guestId, null, { purpose: d.purpose, granted: d.granted })
    return { notice: d.granted ? 'Consent recorded.' : 'Consent withdrawn.' }
  })
}

export async function requestRedemption(actor: Actor, input: unknown) {
  return run(actor, redeemSchema, input, async (tx, d) => {
    const { outlet } = await needAt(tx, actor, 'cashier', 'pos_orders', d.orderId)
    const o = await lockOrder(tx, d.orderId, d.expectedVersion)
    if (o.status !== 'open') fail('bad_state')
    if (!outlet.loyaltyEnabled || !o.guestId) fail('bad_state')
    const g = await one<{ loyaltyConsent: boolean }>(tx, sql`select loyalty_consent as "loyaltyConsent" from pos_guests where id = ${o.guestId} for update`)
    if (!g || !g.loyaltyConsent) fail('bad_state')
    if (d.points < outlet.minRedeemPoints) fail('bad_state')
    if (d.points > (await balanceOf(tx, o.guestId!))) fail('insufficient_points')
    const gross = await netOfLineDiscounts(tx, d.orderId)
    if (gross <= 0) fail('empty_order')
    const bp = Math.floor((d.points * outlet.redeemValuePaise * 10000) / gross)
    if (bp < 1 || bp > outlet.maxRedeemBp) fail('bad_state')
    await tx.execute(sql`update pos_orders set discount_kind = 'loyalty', loyalty_points = ${d.points}, discount_bp = ${bp}, discount_amount_paise = 0,
      discount_approval_id = case when exists (select 1 from pos_order_lines l where l.order_id = ${d.orderId} and l.status = 'active' and l.discount_bp > 0) then discount_approval_id end where id = ${d.orderId}`)
    return { id: d.orderId, discountBp: bp, version: await bump(tx, d.orderId) }
  })
}
