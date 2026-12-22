import { sql } from 'drizzle-orm'
import * as z from 'zod'
import { fail, isManager, needAt, one, rows, run, writeAudit, type Actor, type Tx } from './core'
import { buildBill, frozenLines } from './snapshot'
import { sessionIdOf } from './sessions'

const idSchema = z.object({ id: z.uuid() })
export const billIdSchema = z.object({ billId: z.uuid() })
export const kotIdSchema = z.object({ kotId: z.uuid() })
export const orderIdSchema = z.object({ orderId: z.uuid() })

/** The next copy number for a subject; the unique key settles two printers at once. */
async function nextCopy(tx: Tx, tenant: string, kind: 'receipt' | 'kot' | 'estimate', subjectId: string, actor: Actor): Promise<number> {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      return await tx.transaction(async (sp) => Number((await one<{ copy_no: number }>(sp, sql`insert into pos_prints (institution_id, subject_kind, subject_id, copy_no, printed_by)
        select ${tenant}, ${kind}, ${subjectId}, coalesce(max(copy_no), 0) + 1, ${actor.id} from pos_prints where subject_kind = ${kind} and subject_id = ${subjectId} returning copy_no`))!.copy_no))
    } catch (e) {
      if ((e as { cause?: { code?: string } }).cause?.code !== '23505') throw e
    }
  }
  return fail('bad_state')
}

const last4 = (r: string | null) => (r ? r.slice(-4) : null)

export async function printReceipt(actor: Actor, input: unknown) {
  return run(actor, billIdSchema, input, async (tx, d, tenant) => {
    const { cap, outlet } = await needAt(tx, actor, 'cashier', 'pos_bills', d.billId)
    const b = await one<Record<string, unknown>>(tx, sql`select b.id, b.number, b.issued_at as "issuedAt", b.channel, b.order_no as "orderNo", b.table_code as "tableCode", b.session_id as "sessionId", b.issuer_name as "issuerName",
        b.issuer_gstin as gstin, b.issuer_address as address, b.fssai_no as fssai, b.issuer_state_code as "stateCode", b.discount_paise::float8 as "discountPaise", b.rounding_paise::float8 as "roundingPaise",
        b.total_paise::float8 as "totalPaise", b.bill_footer as footer from pos_bills b where b.id = ${d.billId}`)
    if (!b) return fail('no_such_record')
    if (!isManager(cap) && (await sessionIdOf(tx, actor))?.id !== b.sessionId) fail('forbidden')
    const copyNo = await nextCopy(tx, tenant, 'receipt', d.billId, actor)
    const lines = await rows(tx, sql`select name, detail, hsn_sac as "hsnSac", qty_milli as "qtyMilli", rate_paise::float8 as "ratePaise", taxable_paise::float8 as "amountPaise" from pos_bill_lines where bill_id = ${d.billId} order by seq`)
    const taxes = await rows(tx, sql`select component, rate_bp as "rateBp", tax_paise::float8 as "taxPaise" from pos_bill_taxes where bill_id = ${d.billId} order by component`)
    const tenders = await rows<{ method: string; amountPaise: number; changePaise: number; reference: string | null }>(tx, sql`select method, amount_paise::float8 as "amountPaise", change_paise::float8 as "changePaise", reference from pos_tenders where bill_id = ${d.billId} order by created_at, id`)
    const tz = (await one<{ z: string }>(tx, sql`select coalesce((select time_zone from finance_settings limit 1), 'Asia/Kolkata') as z`))!.z
    await writeAudit(tx, actor, 'pos.receipt_printed', 'pos_bills', d.billId, null, { copyNo })
    return {
      kind: 'receipt', copyNo, duplicate: copyNo > 1,
      outlet: { name: outlet.name, address: outlet.address },
      issuer: { name: b.issuerName, gstin: b.gstin, fssai: b.fssai, stateCode: b.stateCode },
      address: b.address, number: b.number, issuedAt: new Date(b.issuedAt as string).toISOString(), timeZone: tz, channel: b.channel, tableCode: b.tableCode, orderNo: b.orderNo,
      lines: lines.map((l) => ({ name: l.name, detail: l.detail, hsnSac: l.hsnSac, qty: Number(l.qtyMilli) / 1000, ratePaise: l.ratePaise, amountPaise: l.amountPaise })),
      taxes, discountPaise: b.discountPaise, roundingPaise: b.roundingPaise, totalPaise: b.totalPaise,
      tenders: tenders.map((t) => ({ method: t.method, amountPaise: t.amountPaise, changePaise: t.changePaise, referenceLast4: last4(t.reference) })),
      footer: b.footer,
    }
  })
}

export async function printKot(actor: Actor, input: unknown) {
  return run(actor, kotIdSchema, input, async (tx, d, tenant) => {
    await needAt(tx, actor, 'cashier', 'pos_kots', d.kotId)
    const k = await one<Record<string, unknown>>(tx, sql`select k.id, k.kot_no as "kotNo", k.kind, k.table_code as "tableCode", k.channel, k.order_no as "orderNo", k.register_code as "registerCode", s.code as "stationCode", k.created_at as "createdAt"
      from pos_kots k join pos_stations s on s.id = k.station_id where k.id = ${d.kotId}`)
    if (!k) return fail('no_such_record')
    const copyNo = await nextCopy(tx, tenant, 'kot', d.kotId, actor)
    const lines = await rows(tx, sql`select action, qty, name, detail from pos_kot_lines where kot_id = ${d.kotId} order by name`)
    return { kind: 'kot', copyNo, duplicate: copyNo > 1, ...k, createdAt: new Date(k.createdAt as string).toISOString(), lines }
  })
}

export async function printEstimate(actor: Actor, input: unknown) {
  return run(actor, orderIdSchema, input, async (tx, d, tenant) => {
    const { cap, outlet } = await needAt(tx, actor, 'cashier', 'pos_orders', d.orderId)
    const o = await one<{ id: string; orderNo: number; channel: string; tableCode: string | null; discountBp: number; sessionId: string | null; businessDate: string }>(tx, sql`select o.id, o.order_no as "orderNo", o.channel, t.code as "tableCode", o.discount_bp as "discountBp", o.opened_session_id as "sessionId", o.business_date::text as "businessDate"
      from pos_orders o left join pos_tables t on t.id = o.table_id where o.id = ${d.orderId}`)
    if (!o) return fail('no_such_record')
    const session = await sessionIdOf(tx, actor)
    if (!isManager(cap) && session?.id !== o.sessionId) fail('forbidden')
    const businessDate = session?.businessDate ?? o.businessDate
    const copyNo = await nextCopy(tx, tenant, 'estimate', d.orderId, actor)
    const frozen = await frozenLines(tx, d.orderId, o.discountBp)
    const preview = await (async () => {
      try { return frozen.length ? (await buildBill(tx, tenant, outlet, frozen, businessDate)).totalPaise : null } catch { return null }
    })()
    return {
      kind: 'estimate', notATaxInvoice: true, label: 'ESTIMATE - NOT A TAX INVOICE', copyNo, duplicate: copyNo > 1, outlet: { name: outlet.name }, orderNo: o.orderNo, channel: o.channel, tableCode: o.tableCode,
      lines: frozen.map((l) => ({ name: l.name, detail: l.detail, qty: l.qtyMilli / 1000, ratePaise: l.ratePaise })), discountBp: o.discountBp, previewTotalPaise: preview,
    }
  })
}
export { idSchema }
