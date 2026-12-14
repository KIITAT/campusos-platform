import { sql } from 'drizzle-orm'
import * as z from 'zod'
import { fail, hasAdmin, lineList, isManager, need, one, rejectCardNumber, rows, run, sha256, writeAudit, type Actor, type Tx } from './core'

const lineSchema = z.object({ billLineId: z.uuid(), qtyMilli: z.coerce.number().int().min(1).max(99_000) })
export const requestSchema = z.object({
  kind: z.enum(['discount', 'cancel', 'credit']),
  targetId: z.uuid(),
  reason: z.string().trim().min(5).max(200),
  discountBp: z.coerce.number().int().min(1).max(10000).optional(),
  lines: z.preprocess(lineList, z.array(lineSchema).max(100).optional()),
}).meta({ id: 'PosApprovalRequest' })
export const decideSchema = z.object({ approvalId: z.uuid(), decision: z.enum(['approve', 'reject']), note: z.string().trim().max(200).optional() }).meta({ id: 'PosApprovalDecision' })

export type Binding = { kind: 'discount' | 'cancel' | 'credit'; targetId: string; discountBp?: number | null; lines?: { billLineId: string; qtyMilli: number }[] | null }

/** The canonical form an approval is bound to (D1517): the same request later or elsewhere hashes differently. */
export function bindingOf(b: Binding) {
  const lines = b.lines ? [...b.lines].sort((x, y) => (x.billLineId < y.billLineId ? -1 : 1)).map((l) => ({ billLineId: l.billLineId, qtyMilli: l.qtyMilli })) : null
  return { kind: b.kind, targetId: b.targetId, discountBp: b.discountBp ?? null, lines }
}
export const bindingHash = (b: Binding) => sha256(JSON.stringify(bindingOf(b)))

/** Match Finance's rounding of the discount on each line. */
export async function discountAmount(tx: Tx, orderId: string, discountBp: number) {
  const amount = await one<{ paise: number }>(tx, sql`select coalesce(sum(round(qty * unit_rate_paise * ${discountBp} / 10000.0)), 0)::float8 as paise
    from pos_order_lines where order_id = ${orderId} and status = 'active'`)
  return amount!.paise
}

export async function requestApproval(actor: Actor, input: unknown) {
  return run(actor, requestSchema, input, async (tx, d, tenant) => {
    const { outlet } = await need(tx, actor, 'cashier')
    rejectCardNumber(d.reason)
    let amount = 0
    if (d.kind === 'discount') {
      if (!d.discountBp || d.discountBp > outlet.maxDiscountBp) fail('bad_state')
      if (!(await one(tx, sql`select 1 as x from pos_orders where id = ${d.targetId}`))) fail('no_such_record')
      amount = await discountAmount(tx, d.targetId, d.discountBp!)
      if (outlet.approvalThresholdPaise > 0 && amount <= outlet.approvalThresholdPaise) return { approvalId: null, needed: false }
    } else if (d.kind === 'credit') {
      if (!d.lines?.length) fail('bad_state')
      if (!(await one(tx, sql`select 1 as x from pos_bills where id = ${d.targetId}`))) fail('no_such_record')
      for (const l of d.lines!) {
        const bl = await one<{ q: number; t: number }>(tx, sql`select qty_milli as q, taxable_paise::float8 as t from pos_bill_lines where id = ${l.billLineId} and bill_id = ${d.targetId}`)
        if (!bl) fail('no_such_record')
        amount += Math.round((Number(bl!.t) * l.qtyMilli) / bl!.q)
      }
    } else if (!(await one(tx, sql`select 1 as x from pos_orders where id = ${d.targetId}`))) fail('no_such_record')
    const b: Binding = { kind: d.kind, targetId: d.targetId, discountBp: d.discountBp ?? null, lines: d.lines ?? null }
    const made = await one<{ id: string }>(tx, sql`insert into pos_approvals (institution_id, outlet_id, kind, target_id, binding, binding_hash, amount_paise, reason, requested_by)
      values (${tenant}, ${outlet.id}, ${d.kind}, ${d.targetId}, ${JSON.stringify(bindingOf(b))}::jsonb, ${bindingHash(b)}, ${amount}, ${d.reason}, ${actor.id}) returning id`)
    await writeAudit(tx, actor, 'pos.approval_requested', 'pos_approvals', made!.id, null, { kind: d.kind })
    return { approvalId: made!.id, needed: true }
  })
}

export async function decideApproval(actor: Actor, input: unknown) {
  return run(actor, decideSchema, input, async (tx, d) => {
    await need(tx, actor, 'manager')
    rejectCardNumber(d.note)
    const a = await one<{ status: string; requestedBy: string }>(tx, sql`select status, requested_by as "requestedBy" from pos_approvals where id = ${d.approvalId} for update`)
    if (!a) fail('no_such_record')
    if (a!.status !== 'pending') fail('approval_expired')
    if (a!.requestedBy === actor.id) fail('same_person')
    await tx.execute(sql`update pos_approvals set status = ${d.decision === 'approve' ? 'approved' : 'rejected'}, decided_by = ${actor.id}, decided_at = now(), decision_note = ${d.note ?? null} where id = ${d.approvalId}`)
    await writeAudit(tx, actor, 'pos.approval_decided', 'pos_approvals', d.approvalId, null, { decision: d.decision })
    return { notice: d.decision === 'approve' ? 'Approved.' : 'Rejected.' }
  })
}

/** Single use, 24 hours, bound to what it was asked for, decided by someone who is still a manager (D1517). */
export async function consumeApproval(tx: Tx, actor: Actor, approvalId: string, expected: Binding, discountPaise?: number) {
  const a = await one<{ status: string; kind: string; targetId: string; hash: string; decidedBy: string | null; fresh: boolean; amount: number }>(tx,
    sql`select status, kind, target_id as "targetId", binding_hash as hash, decided_by as "decidedBy", (requested_at > now() - interval '24 hours') as fresh, amount_paise::float8 as amount
      from pos_approvals where id = ${approvalId} for update`)
  if (!a) return fail('approval_expired')
  if (a.status !== 'approved' || !a.fresh || a.kind !== expected.kind || a.targetId !== expected.targetId || a.hash !== bindingHash(expected)) return fail('approval_expired')
  if (discountPaise !== undefined && discountPaise > a.amount) return fail('approval_expired')
  const by = await one<{ role: string; capability: string | null }>(tx, sql`select u.role, (select capability from pos_staff s where s.user_id = u.id) as capability from users u where u.id = ${a.decidedBy}`)
  if (!by || !(hasAdmin(by.role) || by.capability === 'manager')) return fail('approval_expired')
  if (expected.kind === 'credit' && a.decidedBy === actor.id) return fail('same_person')
  await tx.execute(sql`update pos_approvals set status = 'used', used_at = now() where id = ${approvalId}`)
  return { decidedBy: a.decidedBy! }
}

export const listSchema = z.object({ status: z.enum(['pending', 'approved', 'rejected', 'used']).optional() })
export async function listApprovals(actor: Actor, input: unknown = {}) {
  return run(actor, listSchema, input ?? {}, async (tx, d) => {
    const { cap } = await need(tx, actor, 'cashier')
    return rows<{ id: string; kind: string; targetId: string; amountPaise: number; reason: string; status: string; requestedBy: string; requestedAt: string }>(tx,
      sql`select id, kind, target_id as "targetId", amount_paise::float8 as "amountPaise", reason, status, requested_by as "requestedBy", requested_at as "requestedAt" from pos_approvals
        where (${d.status ?? null}::text is null or status = ${d.status ?? null}) and (${isManager(cap)} or requested_by = ${actor.id}) order by requested_at desc limit 100`)
  })
}
