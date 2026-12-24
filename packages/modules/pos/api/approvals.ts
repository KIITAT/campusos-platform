import { sql } from 'drizzle-orm'
import * as z from 'zod'
import { manualWith, withinFixedLimit } from './discounts'
import { fail, hasAdmin, lineList, isManager, need, needAt, one, outletHint, rejectCardNumber, rows, run, sha256, writeAudit, type Actor, type Tx } from './core'

const lineSchema = z.object({ billLineId: z.uuid(), qtyMilli: z.coerce.number().int().min(1).max(99_000) })
export const requestSchema = z.object({
  kind: z.enum(['discount', 'cancel', 'credit']),
  targetId: z.uuid(),
  reason: z.string().trim().min(5).max(200),
  discountBp: z.preprocess((v) => (v === '' ? undefined : v), z.coerce.number().int().min(1).max(10000).optional()),
  amountPaise: z.preprocess((v) => (v === '' ? undefined : v), z.coerce.number().int().min(1).max(10_000_000).optional()),
  lineId: z.preprocess((v) => (v === '' ? undefined : v), z.uuid().optional()),
  lines: z.preprocess(lineList, z.array(lineSchema).max(200).optional()),
}).meta({ id: 'PosApprovalRequest' })
export const decideSchema = z.object({ approvalId: z.uuid(), decision: z.enum(['approve', 'reject']), note: z.string().trim().max(200).optional() }).meta({ id: 'PosApprovalDecision' })

export type Binding = { kind: 'discount' | 'cancel' | 'credit'; targetId: string; discountBp?: number | null; lines?: { billLineId: string; qtyMilli: number }[] | null; amountPaise?: number | null; lineId?: string | null }

/** The canonical form an approval is bound to (D1517): the same request later or elsewhere hashes differently. */
export function bindingOf(b: Binding) {
  const lines = b.lines ? [...b.lines].sort((x, y) => (x.billLineId < y.billLineId ? -1 : 1)).map((l) => ({ billLineId: l.billLineId, qtyMilli: l.qtyMilli })) : null
  // Appended only when given, so approvals already open keep their hash (D2340).
  return { kind: b.kind, targetId: b.targetId, discountBp: b.discountBp ?? null, lines, ...(b.amountPaise ? { amountPaise: b.amountPaise } : {}), ...(b.lineId ? { lineId: b.lineId } : {}) }
}
export const bindingHash = (b: Binding) => sha256(JSON.stringify(bindingOf(b)))

export async function requestApproval(actor: Actor, input: unknown) {
  return run(actor, requestSchema, input, async (tx, d, tenant) => {
    const { outlet } = await needAt(tx, actor, 'cashier', d.kind === 'credit' ? 'pos_bills' : 'pos_orders', d.targetId)
    rejectCardNumber(d.reason)
    let amount = 0
    if (d.kind === 'discount') {
      if (!d.discountBp === !d.amountPaise || (d.lineId && !d.discountBp)) fail('bad_state')
      // The order-level percentage keeps its old refusal; line and fixed discounts say they are over the limit.
      if (d.discountBp && d.discountBp > outlet.maxDiscountBp) fail(d.lineId ? 'discount_too_large' : 'bad_state')
      if (d.amountPaise) await withinFixedLimit(tx, outlet, d.targetId, d.amountPaise)
      amount = await manualWith(tx, outlet, d.targetId, d.lineId ? { line: { id: d.lineId, bp: d.discountBp! } } : { order: d.amountPaise ? { kind: 'fixed', bp: 0, amountPaise: d.amountPaise } : { kind: 'manual', bp: d.discountBp!, amountPaise: 0 } })
      if (amount <= outlet.approvalThresholdPaise) return { approvalId: null, needed: false }
    } else if (d.kind === 'credit') {
      if (!d.lines?.length) fail('bad_state')
      for (const l of d.lines!) {
        const bl = await one<{ q: number; t: number }>(tx, sql`select qty_milli as q, taxable_paise::float8 as t from pos_bill_lines where id = ${l.billLineId} and bill_id = ${d.targetId}`)
        if (!bl) fail('no_such_record')
        amount += Math.round((Number(bl!.t) * l.qtyMilli) / bl!.q)
      }
    }
    const b: Binding = { kind: d.kind, targetId: d.targetId, discountBp: d.discountBp ?? null, lines: d.lines ?? null, amountPaise: d.amountPaise, lineId: d.lineId }
    const made = await one<{ id: string }>(tx, sql`insert into pos_approvals (institution_id, outlet_id, kind, target_id, binding, binding_hash, amount_paise, reason, requested_by)
      values (${tenant}, ${outlet.id}, ${d.kind}, ${d.targetId}, ${JSON.stringify(bindingOf(b))}::jsonb, ${bindingHash(b)}, ${amount}, ${d.reason}, ${actor.id}) returning id`)
    await writeAudit(tx, actor, 'pos.approval_requested', 'pos_approvals', made!.id, null, { kind: d.kind })
    return { approvalId: made!.id, needed: true }
  })
}

export async function decideApproval(actor: Actor, input: unknown) {
  return run(actor, decideSchema, input, async (tx, d) => {
    await needAt(tx, actor, 'manager', 'pos_approvals', d.approvalId)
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
  const a = await one<{ outletId: string; status: string; kind: string; targetId: string; hash: string; decidedBy: string | null; fresh: boolean; amount: number }>(tx,
    sql`select outlet_id as "outletId", status, kind, target_id as "targetId", binding_hash as hash, decided_by as "decidedBy", (requested_at > now() - interval '24 hours') as fresh, amount_paise::float8 as amount
      from pos_approvals where id = ${approvalId} for update`)
  if (!a) return fail('approval_expired')
  if (a.status !== 'approved' || !a.fresh || a.kind !== expected.kind || a.targetId !== expected.targetId || a.hash !== bindingHash(expected)) return fail('approval_expired')
  if (discountPaise !== undefined && discountPaise > a.amount) return fail('approval_expired')
  const by = await one<{ role: string; capability: string | null }>(tx, sql`select u.role, (select capability from pos_staff s where s.user_id = u.id and s.outlet_id = ${a.outletId}) as capability from users u where u.id = ${a.decidedBy}`)
  if (!by || !(hasAdmin(by.role) || by.capability === 'manager')) return fail('approval_expired')
  if (expected.kind === 'credit' && a.decidedBy === actor.id) return fail('same_person')
  await tx.execute(sql`update pos_approvals set status = 'used', used_at = now() where id = ${approvalId}`)
  return { decidedBy: a.decidedBy! }
}

export const listSchema = z.object({ status: z.enum(['pending', 'approved', 'rejected', 'used']).optional(), ...outletHint })
export async function listApprovals(actor: Actor, input: unknown = {}) {
  return run(actor, listSchema, input ?? {}, async (tx, d) => {
    const { cap, outlet } = await need(tx, actor, 'cashier', d.outletId)
    return rows<{ id: string; kind: string; targetId: string; amountPaise: number; reason: string; status: string; requestedBy: string; requestedAt: string }>(tx,
      sql`select id, kind, target_id as "targetId", amount_paise::float8 as "amountPaise", reason, status, requested_by as "requestedBy", requested_at as "requestedAt" from pos_approvals
        where outlet_id = ${outlet.id} and (${d.status ?? null}::text is null or status = ${d.status ?? null}) and (${isManager(cap)} or requested_by = ${actor.id}) order by requested_at desc limit 100`)
  })
}
