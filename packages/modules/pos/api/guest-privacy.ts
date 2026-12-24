import { sql } from 'drizzle-orm'
import * as z from 'zod'
import { fail, need, one, outletHint, rejectCardNumber, rows, run, writeAudit, type Actor, type Tx } from './core'

export const eraseSchema = z.object({ guestId: z.uuid(), reason: z.string().trim().min(5).max(200), ...outletHint }).meta({ id: 'PosGuestErase' })
export const exportSchema = z.object({ id: z.uuid(), ...outletHint })

/** Delete the profile; the ledger goes by cascade and orders forget the guest (D1547). Bills and credit notes stay. */
export async function eraseGuest(actor: Actor, input: unknown) {
  return run(actor, eraseSchema, input, async (tx, d) => {
    await need(tx, actor, 'manager', d.outletId)
    rejectCardNumber(d.reason)
    const g = await one(tx, sql`select 1 as x from pos_guests where id = ${d.guestId} for update`)
    if (!g) fail('no_such_record')
    await tx.execute(sql`delete from pos_guests where id = ${d.guestId}`)
    await writeAudit(tx, actor, 'pos.guest_erased', 'pos_guests', d.guestId, d.reason)
    return { notice: 'Guest erased.' }
  })
}

export async function exportGuest(actor: Actor, input: unknown) {
  return run(actor, exportSchema, input, async (tx, d) => {
    await need(tx, actor, 'manager', d.outletId)
    const profile = await one<Record<string, unknown>>(tx, sql`select name, phone_norm as phone, email, loyalty_consent as "loyaltyConsent", loyalty_consent_at as "loyaltyConsentAt", marketing_consent as "marketingConsent", marketing_consent_at as "marketingConsentAt" from pos_guests where id = ${d.id}`)
    if (!profile) return fail('no_such_record')
    const ledger = await rows(tx, sql`select created_at as at, kind, points from pos_loyalty_ledger where guest_id = ${d.id} order by created_at, id`)
    await writeAudit(tx, actor, 'pos.guest_exported', 'pos_guests', d.id, null)
    return { profile: { name: profile.name, phone: profile.phone, email: profile.email, consents: { loyalty: profile.loyaltyConsent, loyaltyAt: profile.loyaltyConsentAt, marketing: profile.marketingConsent, marketingAt: profile.marketingConsentAt } }, ledger }
  })
}

/** Inactivity expiry (D1548): a guest idle for the outlet's number of days with a balance loses it in one row. */
export async function expirePoints(tx: Tx, tenant: string): Promise<number> {
  // A redemption holds the guest row. Lock candidates in order, then read
  // their balances and activity again after any concurrent write commits.
  const expired = sql`
    select l.guest_id, sum(l.points) as balance
    from pos_loyalty_ledger l
    where l.institution_id = ${tenant}
    group by l.guest_id
    having sum(l.points) > 0 and max(l.created_at) < now() - make_interval(days => (
      -- One value for the tenant: the longest of the active loyalty outlets, and no expiry if any of them has none (NEW-1445).
      select case when count(*) = count(points_expiry_days) then max(points_expiry_days) end
      from pos_outlets where institution_id = ${tenant} and active and loyalty_enabled))`
  const candidates = await rows<{ id: string }>(tx, sql`select g.id from pos_guests g join (${expired}) e on e.guest_id = g.id
    where g.institution_id = ${tenant} order by g.id for update of g`)
  if (candidates.length === 0) return 0
  const r = await tx.execute(sql`insert into pos_loyalty_ledger (institution_id, guest_id, kind, points)
    select ${tenant}, e.guest_id, 'expire', -e.balance from (${expired}) e
    where e.guest_id = any(${`{${candidates.map(({ id }) => id).join(',')}}`}::uuid[]) returning 1`)
  return r.rows.length
}
