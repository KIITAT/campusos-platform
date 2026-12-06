import { and, eq, inArray, sql } from 'drizzle-orm'
import { withTenant } from '@campusos/db'
import * as wf from '@campusos/db/workflow'
import * as z from 'zod'
import {
  invoiceLines,
  invoices,
  journalLines,
  journals,
  materialRequestLines,
  materialRequests,
  orderLines,
  orders,
  paymentAllocations,
  parties,
  payments,
} from '../schema'
import { FinanceError, named, requireStaff, tenantOf, type Actor, type Tx } from './core'
import { approvalViewOfRequest } from './buying'
import { approvalViewOfInvoice } from './invoices'
import { approvalViewOfJournal } from './journals'
import { approvalViewOfPayment } from './payments'
import { APPROVABLE, LABEL, PAGE, decide, financeName, fingerprint, legacyApproval, ruleFor } from './setup'
import { countsAsApproval, creatorOf, singleOfficerHere } from './sod'
import { approvalViewOfOrder } from './trade'

/**
 * Approving a draft, for every kind of document that can need it.
 *
 * Each kind says what an approver signs (its substance, fingerprinted) and
 * what it is worth (which rule it falls under). The approval is for the draft
 * as it stands: change it afterwards and it needs approving again.
 */

type Approvable = (typeof APPROVABLE)[number]

async function viewOf(tx: Tx, docType: Approvable, docId: string, lock = false): Promise<{ view: unknown; amountPaise: number; draft: boolean; number: string | null }> {
  switch (docType) {
    case 'purchase_order': {
      const q = tx.select().from(orders).where(eq(orders.id, docId))
      const [o] = lock ? await q.for('update') : await q
      if (!o || o.kind !== 'purchase_order') break
      const ls = await tx.select().from(orderLines).where(eq(orderLines.orderId, docId))
      return { view: approvalViewOfOrder(o, ls), amountPaise: o.totalPaise, draft: o.docstatus === 'draft', number: o.number }
    }
    case 'purchase_invoice': {
      const q = tx.select().from(invoices).where(eq(invoices.id, docId))
      const [i] = lock ? await q.for('update') : await q
      if (!i || i.kind !== 'purchase') break
      const ls = await tx.select().from(invoiceLines).where(eq(invoiceLines.invoiceId, docId))
      return { view: approvalViewOfInvoice(i, ls.sort((a, b) => a.seq - b.seq)), amountPaise: i.totalPaise, draft: i.docstatus === 'draft', number: i.number }
    }
    case 'payment_pay': {
      const q = tx.select().from(payments).where(eq(payments.id, docId))
      const [p] = lock ? await q.for('update') : await q
      if (!p || p.kind !== 'pay') break
      const allocs = await tx.select().from(paymentAllocations).where(eq(paymentAllocations.paymentId, docId))
      return { view: approvalViewOfPayment(p, allocs), amountPaise: p.amountPaise, draft: p.docstatus === 'draft', number: p.number }
    }
    case 'journal': {
      const q = tx.select().from(journals).where(eq(journals.id, docId))
      const [j] = lock ? await q.for('update') : await q
      if (!j) break
      const ls = await tx.select().from(journalLines).where(eq(journalLines.journalId, docId))
      const sorted = ls.sort((a, b) => a.seq - b.seq)
      const debit = sorted.reduce((n, l) => n + l.debitPaise, 0)
      const credit = sorted.reduce((n, l) => n + l.creditPaise, 0)
      return { view: approvalViewOfJournal(j, sorted), amountPaise: Math.max(debit, credit), draft: j.docstatus === 'draft', number: j.number }
    }
    case 'material_request': {
      const q = tx.select().from(materialRequests).where(eq(materialRequests.id, docId))
      const [r] = lock ? await q.for('update') : await q
      if (!r) break
      const ls = await tx.select().from(materialRequestLines).where(eq(materialRequestLines.requestId, docId))
      // Weighed as the request is submitted: by its items' standard rates.
      const res = await tx.execute(sql`
        select coalesce(sum(l.qty_milli * coalesce(i.standard_rate_paise, 0) / 1000), 0)::bigint as v
          from finance_material_request_lines l join finance_items i on i.id = l.item_id
         where l.request_id = ${docId}`)
      return { view: approvalViewOfRequest(r, ls), amountPaise: Number((res.rows[0] as { v: number }).v), draft: r.docstatus === 'draft', number: r.number }
    }
  }
  throw new FinanceError(404, 'no_such_document', 'no such document')
}

export const decideSchema = z
  .object({
    docType: z.enum(APPROVABLE),
    docId: z.uuid(),
    decision: z.enum(['approved', 'rejected']),
    note: z
      .string()
      .trim()
      .max(500)
      .optional()
      .transform((v) => (v ? v : undefined)),
  })
  .meta({ id: 'FinanceApprovalDecision' })

export async function decideApproval(actor: Actor, input: unknown) {
  const tenant = tenantOf(actor)
  const data = decideSchema.parse(input)
  return withTenant(tenant, (tx) =>
    named(async () => {
      const { view, amountPaise, draft, number } = await viewOf(tx, data.docType, data.docId, true)
      if (!draft) throw new FinanceError(409, 'not_a_draft', 'only a draft is approved')
      await decide(tx, tenant, actor, data.docType, data.docId, view, amountPaise, data.decision, data.note, number)
      return { notice: data.decision === 'approved' ? 'Approved.' : 'Refused.' }
    }),
  )
}

/**
 * Keep the approval request in step with a draft as it is saved (P2-01): a
 * draft that falls under a rule gets a request, so the approvals inbox sees it;
 * a changed draft gets a new one. A document that is no longer a draft has
 * none open.
 */
export async function syncApproval(tx: Tx, institutionId: string, docType: Approvable, docId: string): Promise<void> {
  const { view, amountPaise, draft, number } = await viewOf(tx, docType, docId)
  if (!draft) {
    await wf.withdrawRequest(tx, docType, docId)
    return
  }
  const creator = await creatorOf(tx, docType, docId)
  if (!creator) return
  await wf.openRequest(tx, institutionId, {
    docType,
    docId,
    fingerprint: fingerprint(view),
    amountPaise,
    creatorId: creator,
    title: `${LABEL[docType]} ${number ?? 'draft'}`,
    link: `${PAGE[docType]}${docId}`,
  })
}

/** A draft is deleted or cancelled: its request goes with it. */
export async function withdrawApproval(tx: Tx, docType: Approvable, docId: string): Promise<void> {
  await wf.withdrawRequest(tx, docType, docId)
}

/** Whether a draft needs an approval, and from whom. */
export async function approvalNeeded(tx: Tx, docType: Approvable, docId: string) {
  const { amountPaise } = await viewOf(tx, docType, docId)
  return ruleFor(tx, docType, amountPaise)
}

/**
 * Drafts waiting for an approval this reader may give: each draft of a kind
 * that can need one, weighed against the rules, less those already approved
 * as they stand. A refusal stays in the list, marked, until the draft changes
 * and is approved, or is deleted.
 */
export async function pendingApprovals(actor: Actor) {
  const tenant = requireStaff(actor)
  return withTenant(tenant, async (tx) => {
    const drafts: { docType: Approvable; id: string; number: string | null; createdAt: Date }[] = [
      ...(await tx.select({ id: orders.id, number: orders.number, createdAt: orders.createdAt }).from(orders)
        .where(and(eq(orders.kind, 'purchase_order'), eq(orders.docstatus, 'draft')))).map((r) => ({ docType: 'purchase_order' as const, ...r })),
      ...(await tx.select({ id: invoices.id, number: invoices.number, createdAt: invoices.createdAt }).from(invoices)
        .where(and(eq(invoices.kind, 'purchase'), eq(invoices.docstatus, 'draft')))).map((r) => ({ docType: 'purchase_invoice' as const, ...r })),
      ...(await tx.select({ id: payments.id, number: payments.number, createdAt: payments.createdAt }).from(payments)
        .where(and(eq(payments.kind, 'pay'), eq(payments.docstatus, 'draft')))).map((r) => ({ docType: 'payment_pay' as const, ...r })),
      ...(await tx.select({ id: journals.id, number: journals.number, createdAt: journals.createdAt }).from(journals)
        .where(eq(journals.docstatus, 'draft'))).map((r) => ({ docType: 'journal' as const, ...r })),
      ...(await tx.select({ id: materialRequests.id, number: materialRequests.number, createdAt: materialRequests.createdAt }).from(materialRequests)
        .where(eq(materialRequests.docstatus, 'draft'))).map((r) => ({ docType: 'material_request' as const, ...r })),
    ]
    const out: {
      docType: Approvable
      docId: string
      number: string | null
      amountPaise: number
      approver: string
      refused: boolean
      createdAt: Date
      href: string
    }[] = []
    const solo = await singleOfficerHere(tx)
    for (const d of drafts) {
      // A reader who made the draft cannot approve it, so is not asked (P0-07).
      const creator = await creatorOf(tx, d.docType, d.id)
      if (!solo && creator === actor.id) continue
      const { view, amountPaise } = await viewOf(tx, d.docType, d.id)
      const rule = await ruleFor(tx, d.docType, amountPaise)
      if (!rule) continue
      const print = fingerprint(view)
      const atPrint = await wf.liveRequest(tx, d.docType, d.id)
      const live = atPrint && atPrint.fingerprint === print ? atPrint : null
      const st = live ? await wf.stateOf(tx, tenant, live) : { status: 'none', step: 1 }
      if (st.status === 'approved') continue
      // An approval from before the workflow engine still counts, for a one-step rule.
      const old = rule.steps.length === 1 ? await legacyApproval(tx, d.docType, d.id, print) : null
      if (old?.decision === 'approved' && countsAsApproval(old.decidedBy, creator, solo)) continue
      const asked: wf.Request = live ?? {
        id: '', docType: d.docType, docId: d.id, fingerprint: print, amountPaise, ruleId: rule.id, steps: rule.steps,
        creatorId: creator ?? '', title: '', link: '', payload: null, status: 'pending', step: 1, stepSince: new Date(), escalatedStep: 0,
      }
      if (!(await wf.mayDecide(tx, tenant, actor, asked, st.step)).ok) continue
      const latest = await wf.latestRequest(tx, d.docType, d.id)
      out.push({
        docType: d.docType,
        docId: d.id,
        number: d.number,
        amountPaise,
        approver: financeName(rule.steps[st.step - 1]!),
        refused: (latest?.status === 'rejected' && latest.fingerprint === print) || old?.decision === 'rejected',
        createdAt: d.createdAt,
        href: `${PAGE[d.docType]}${d.id}`,
      })
    }
    return out.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
  })
}

const KIND_LABEL: Record<Approvable, string> = {
  purchase_order: 'Purchase order',
  purchase_invoice: 'Purchase invoice',
  payment_pay: 'Payment',
  journal: 'Journal voucher',
  material_request: 'Material request',
}

/**
 * The same waiting drafts as `pendingApprovals`, in the shape every module
 * contributes to the host's cross-module approvals feed (P2-23, W9). It is
 * built from `pendingApprovals`, so the rule, the approver and the
 * segregation-of-duties checks are those, not a second copy. The party is the
 * document's own where it has one.
 */
export async function approvalFeed(actor: Actor) {
  const waiting = await pendingApprovals(actor)
  const tenant = tenantOf(actor)
  const ids = (type: Approvable) => waiting.filter((w) => w.docType === type).map((w) => w.docId)
  const names = new Map<string, string>()
  await withTenant(tenant, async (tx) => {
    const add = (rows: { id: string; name: string }[]) => rows.forEach((r) => names.set(r.id, r.name))
    if (ids('purchase_order').length) add(await tx.select({ id: orders.id, name: parties.name }).from(orders).innerJoin(parties, eq(parties.id, orders.partyId)).where(inArray(orders.id, ids('purchase_order'))))
    if (ids('purchase_invoice').length) add(await tx.select({ id: invoices.id, name: parties.name }).from(invoices).innerJoin(parties, eq(parties.id, invoices.partyId)).where(inArray(invoices.id, ids('purchase_invoice'))))
    if (ids('payment_pay').length) add(await tx.select({ id: payments.id, name: parties.name }).from(payments).innerJoin(parties, eq(parties.id, payments.partyId)).where(inArray(payments.id, ids('payment_pay'))))
  })
  return {
    items: waiting.map((w) => ({
      document: `${KIND_LABEL[w.docType]} ${w.number ?? '(draft)'}`,
      party: names.get(w.docId) ?? null,
      amountPaise: w.amountPaise,
      href: w.href,
      since: w.createdAt.toISOString(),
    })),
  }
}
