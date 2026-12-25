import { sql } from 'drizzle-orm'
import * as z from 'zod'
import { fail, isManager, needAt, one, rows, run, writeAudit, type Actor, type Tx } from './core'
import { billOrder, buildBill, frozenLines } from './snapshot'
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
    const b = await one<Record<string, unknown>>(tx, sql`select b.id, b.number, coalesce(b.offline_issued_at, b.issued_at) as "issuedAt", b.channel, b.order_no as "orderNo", b.table_code as "tableCode", b.session_id as "sessionId", b.issuer_name as "issuerName",
        b.issuer_gstin as gstin, b.issuer_address as address, b.fssai_no as fssai, b.issuer_state_code as "stateCode", b.discount_paise::float8 as "discountPaise", b.rounding_paise::float8 as "roundingPaise",
        b.total_paise::float8 as "totalPaise", b.net_paise::float8 as "netPaise", b.lease_id as "leaseId", b.offline_hash as "offlineHash", b.bill_footer as footer, b.hash_version as "hashVersion", b.prices_include_tax as "pricesIncludeTax",
        b.buyer_name as "buyerName", b.buyer_gstin as "buyerGstin", b.buyer_address as "buyerAddress", b.order_id as "orderId" from pos_bills b where b.id = ${d.billId}`)
    if (!b) return fail('no_such_record')
    if (!isManager(cap) && (await sessionIdOf(tx, actor))?.id !== b.sessionId) fail('forbidden')
    const copyNo = await nextCopy(tx, tenant, 'receipt', d.billId, actor)
    const lines = await receiptLines(tx, d.billId, Number(b.hashVersion))
    const guest = b.buyerName ? null : await one<{ name: string | null }>(tx, sql`select coalesce(g.name, o.guest_name) as name from pos_orders o left join pos_guests g on g.id = o.guest_id where o.id = ${b.orderId}`)
    const buyer = b.buyerName ? { name: b.buyerName, gstin: b.buyerGstin, address: b.buyerAddress } : guest?.name ? { name: guest.name } : null
    const taxes = await rows(tx, sql`select component, rate_bp as "rateBp", tax_paise::float8 as "taxPaise" from pos_bill_taxes where bill_id = ${d.billId} order by component`)
    const tenders = await rows<{ method: string; amountPaise: number; changePaise: number; reference: string | null }>(tx, sql`select method, amount_paise::float8 as "amountPaise", change_paise::float8 as "changePaise", reference from pos_tenders where bill_id = ${d.billId} order by created_at, id`)
    const tz = (await one<{ z: string }>(tx, sql`select coalesce((select time_zone from finance_settings limit 1), 'Asia/Kolkata') as z`))!.z
    await writeAudit(tx, actor, 'pos.receipt_printed', 'pos_bills', d.billId, null, { copyNo })
    return {
      kind: 'receipt', copyNo, duplicate: copyNo > 1,
      outlet: { name: outlet.name, address: outlet.address },
      issuer: { name: b.issuerName, gstin: b.gstin, fssai: b.fssai, stateCode: b.stateCode },
      address: b.address, number: b.number, issuedAt: new Date(b.issuedAt as string).toISOString(), timeZone: tz, channel: b.channel, tableCode: b.tableCode, orderNo: b.orderNo,
      lines, buyer, pricesIncludeTax: b.pricesIncludeTax,
      taxes, discountPaise: b.discountPaise, roundingPaise: b.roundingPaise, totalPaise: b.totalPaise, netPaise: b.netPaise,
      // What the till printed under the total, so a reprint can be matched to the paper (D2401).
      offline: b.leaseId ? { checkCode: String(b.offlineHash).slice(0, 8) } : null,
      tenders: tenders.map((t) => ({ method: t.method, amountPaise: t.amountPaise, changePaise: t.changePaise, referenceLast4: last4(t.reference) })),
      footer: b.footer,
    }
  })
}

/**
 * The lines as a guest reads them. A version-2 bill may hold two bill lines for one order line (the paise split),
 * so they are one line again at the menu amount; a version-1 bill prints as it always did.
 */
export async function receiptLines(tx: Tx, billId: string, hashVersion: number) {
  const ls = await rows<{ orderLineId: string | null; name: string; detail: string | null; hsnSac: string; qtyMilli: number; ratePaise: number; amountPaise: number; menuAmountPaise: number | null; discountPaise: number }>(tx,
    sql`select order_line_id as "orderLineId", name, detail, hsn_sac as "hsnSac", qty_milli as "qtyMilli", rate_paise::float8 as "ratePaise", taxable_paise::float8 as "amountPaise", menu_amount_paise::float8 as "menuAmountPaise", discount_paise::float8 as "discountPaise"
      from pos_bill_lines where bill_id = ${billId} order by seq`)
  if (hashVersion === 1) return ls.map((l) => ({ name: l.name, detail: l.detail, hsnSac: l.hsnSac, qty: Number(l.qtyMilli) / 1000, ratePaise: l.ratePaise, amountPaise: l.amountPaise }))
  const out = new Map<string, { name: string; detail: string | null; hsnSac: string; qty: number; ratePaise: number; amountPaise: number; discountPaise: number }>()
  for (const l of ls) {
    const g = out.get(l.orderLineId!)
    if (g) g.qty += Number(l.qtyMilli) / 1000
    else out.set(l.orderLineId!, { name: l.name, detail: l.detail, hsnSac: l.hsnSac, qty: Number(l.qtyMilli) / 1000, ratePaise: 0, amountPaise: Number(l.menuAmountPaise), discountPaise: Number(l.discountPaise) })
  }
  // The menu price per unit: the amount before the discounts, over the quantity.
  return [...out.values()].map((g) => ({ ...g, ratePaise: Math.round((g.amountPaise + g.discountPaise) / g.qty) }))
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
    const frozen = await frozenLines(tx, d.orderId)
    const preview = await (async () => {
      try { return frozen.length ? await buildBill(tx, tenant, outlet, await billOrder(tx, d.orderId), frozen, businessDate) : null } catch { return null }
    })()
    const named = await one<{ name: string | null }>(tx, sql`select coalesce(g.name, o.guest_name) as name from pos_orders o left join pos_guests g on g.id = o.guest_id where o.id = ${d.orderId}`)
    const party = preview?.buyer
    return {
      kind: 'estimate', notATaxInvoice: true, label: 'ESTIMATE - NOT A TAX INVOICE', copyNo, duplicate: copyNo > 1, outlet: { name: outlet.name }, orderNo: o.orderNo, channel: o.channel, tableCode: o.tableCode,
      lines: frozen.map((l) => ({ name: l.name, detail: l.detail, qty: l.qty, ratePaise: l.unitRatePaise })), discountBp: o.discountBp, discountPaise: preview?.discountPaise ?? null, previewTotalPaise: preview?.totalPaise ?? null,
      buyer: party ? { name: party.name, gstin: party.gstin, address: party.address } : named?.name ? { name: named.name } : null, pricesIncludeTax: preview?.pricesIncludeTax ?? null,
    }
  })
}
export { idSchema }
