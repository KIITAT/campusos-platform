import { randomUUID } from 'node:crypto'
import { billTotals, expandCombo, priceLine } from '@campusos/money/bill'
import { chainHash, type ChainEntry, type EntryLine } from '@campusos/money/offline'
import * as api from './api'
import { menu, pos, till, type Actor, type Menu, type Pos } from './test-support.test'

/** A desktop till as the tests of offline billing play it (P2-24b). */
export type Pack = Awaited<ReturnType<typeof api.offlinePack>>
export type Uploaded = { id: string; leaseStatus: string; accepted: { id: string; number: string; flags: string[]; replayed?: boolean }[]; lastSeq: number }
export type Pick = { itemId?: string; variantId?: string; comboId?: string; modifierIds?: string[]; qty?: number }
export type Tender = ChainEntry['tenders'][number]
export type Sent = ChainEntry & { prevHash: string; hash: string }

/** A register that holds a lease, as its desktop knows it: the pack, the next number and the chain head. */
export interface Desk { o: Pos; who: Actor; registerId: string; installId: string; leaseId: string; pack: Pack; seq: number; head: string }

export const outletInput = (o: Pos, over: Record<string, unknown> = {}) => ({ id: o.outletId, name: 'Test Cafe', code: 'CAFE', address: '1 Test Road', fsaiNo: '12345678901234', taxTemplateId: o.templateId, offlineEnabled: true, ...over })

export async function armDesk(o: Pos, who: Actor, registerId: string): Promise<Desk> {
  const installId = randomUUID()
  const leaseId = randomUUID()
  const a = (await api.armOffline(who, { registerId, installId, leaseId, lastSeq: 0 })) as { nextSeq: number; chainHead: string }
  const pack = await api.offlinePack(who, { leaseId })
  return { o, who, registerId, installId, leaseId, pack, seq: a.nextSeq, head: a.chainHead }
}

/** An outlet that bills offline, its menu, and a desktop for cashierA on register A with an open session. */
export async function ready(over: Record<string, unknown> = {}, before?: (o: Pos, m: Menu) => Promise<void>) {
  const o = await pos()
  const m = await menu(o)
  await api.saveOutlet(o.admin, outletInput(o, over))
  await before?.(o, m)
  const session = (await till(o, o.cashierA, o.regA)).id
  const d = await armDesk(o, o.cashierA, o.regA)
  return { o, m, d, session }
}

/** The lines of a pick, as the desktop resolves them from its pack (Step b2). */
export function resolve(pack: Pack, picks: Pick[]): EntryLine[] {
  const itemOf = (id: string) => pack.menu.items.find((i) => i.id === id)!
  return picks.flatMap((p): EntryLine[] => {
    const qty = p.qty ?? 1
    const base = (item: ReturnType<typeof itemOf>) => ({ menuItemId: item.id, hsnSac: item.hsnSac, taxTemplateId: item.taxTemplateId, stationId: item.stationId, billLines: [], itemRev: item.rev })
    if (p.comboId) {
      const combo = pack.menu.combos.find((c) => c.id === p.comboId)!
      const group = randomUUID()
      return expandCombo(combo, combo.components, qty).map((part) => {
        const item = itemOf(part.itemId)
        const variant = item.variants.find((v) => v.id === part.variantId)
        return { ...base(item), variantId: part.variantId, comboId: combo.id, comboGroup: group, name: `${combo.name}: ${part.name}`, detail: null, qty: part.qty,
          ratePaise: part.unitRatePaise, financeItemId: variant?.financeItemId ?? item.financeItemId, modifiers: [] }
      })
    }
    const item = itemOf(p.itemId!)
    const variant = item.variants.find((v) => v.id === p.variantId) ?? null
    const rules = item.groups.map((g) => ({ id: g.id, name: g.name, minSelect: g.minSelect, maxSelect: g.maxSelect, modifierIds: g.modifiers.map((m) => m.id) }))
    const picked = (p.modifierIds ?? []).map((id) => {
      const group = item.groups.find((g) => g.modifiers.some((m) => m.id === id))!
      const mod = group.modifiers.find((m) => m.id === id)!
      return { groupId: group.id, modifierId: id, name: mod.name, deltaPaise: mod.deltaPaise }
    })
    const priced = priceLine({ pricePaise: item.pricePaise, hasVariants: item.variants.length > 0 }, variant, rules, picked, qty)
    return [{ ...base(item), variantId: variant?.id ?? null, comboId: null, comboGroup: null, name: item.name + (variant ? ` ${variant.name}` : ''),
      detail: priced.modifiers.map((m) => m.name).join(', ') || null, qty, ratePaise: priced.unitRatePaise, financeItemId: variant?.financeItemId ?? item.financeItemId, modifiers: priced.modifiers }]
  })
}

export type Over = { discountBp?: number; issuedAt?: string; tenders?: Tender[]; channel?: 'dine_in' | 'takeaway'; tableId?: string | null; copies?: number; localToken?: number }

/** The next journal entry of a desktop; `d` moves on. Cash for the whole total unless tenders are given. */
export function entry(d: Desk, picks: Pick[], over: Over = {}): Sent {
  const lines = resolve(d.pack, picks)
  const discountBp = over.discountBp ?? 0
  const t = billTotals({ lines: lines.map((l) => ({ qty: l.qty, ratePaise: l.ratePaise, taxTemplateId: l.taxTemplateId })), discountBp,
    pricesIncludeTax: d.pack.outlet.pricesIncludeTax, roundInvoices: d.pack.roundInvoices, templates: d.pack.taxTemplates })
  lines.forEach((l, i) => { l.billLines = t.lines[i]!.billLines })
  const e: ChainEntry = { id: randomUUID(), seq: d.seq, issuedAt: over.issuedAt ?? new Date().toISOString(), packHash: d.pack.packHash, channel: over.channel ?? 'takeaway', tableId: over.tableId ?? null,
    localToken: over.localToken ?? d.seq, discountBp, lines, tenders: over.tenders ?? [{ method: 'cash', amountPaise: t.totals.totalPaise, changePaise: 0, reference: null }],
    totals: t.totals, taxes: t.taxes, pricesIncludeTax: d.pack.outlet.pricesIncludeTax, copies: over.copies ?? 0 }
  return seal(d, e)
}

/** Chain an entry onto the desktop's journal. */
export function seal(d: Desk, e: ChainEntry): Sent {
  const sent = { ...e, prevHash: d.head, hash: chainHash(d.head, e) }
  d.seq = e.seq + 1
  d.head = sent.hash
  return sent
}

export const upload = async (d: Desk, bills: Sent[], who: Actor = d.who, installId = d.installId) =>
  (await api.uploadOffline(who, { leaseId: d.leaseId, installId, bills })) as Uploaded

export const release = (d: Desk, lastPrintedSeq: number, restored = true) => api.releaseOffline(d.o.managerA, { leaseId: d.leaseId, lastPrintedSeq, restored, reason: 'the till computer was stolen' })

