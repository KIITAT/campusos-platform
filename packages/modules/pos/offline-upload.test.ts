import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { authDb, withTenant } from '@campusos/db'
import { closePeriod, createAccount, createItem, createStockEntry, createWarehouse, updateSettings } from '@campusos/module-finance/api'
import { billTotals, expandCombo, priceLine } from '@campusos/money/bill'
import { chainHash, entryProblem, GENESIS, type ChainEntry, type EntryLine } from '@campusos/money/offline'
import * as api from './api'
import { menu, order, pos, sell, till, waitingOn, type Actor, type Menu, type Pos } from './test-support.test'

// P2-24b step a3: uploading offline bills (D2384 to D2401).

const is = (want: string) => (e: unknown) => (e as { code?: string }).code === want
const q = async <T = Record<string, unknown>>(query: ReturnType<typeof sql>) => (await authDb.execute(query)).rows as T[]
const idOf = async (p: Promise<unknown>) => ((await p) as { id: string }).id

type Pack = Awaited<ReturnType<typeof api.offlinePack>>
type Uploaded = { id: string; leaseStatus: string; accepted: { id: string; number: string; flags: string[]; replayed?: boolean }[]; lastSeq: number }
type Pick = { itemId?: string; variantId?: string; comboId?: string; modifierIds?: string[]; qty?: number }
type Tender = ChainEntry['tenders'][number]
type Sent = ChainEntry & { prevHash: string; hash: string }

/** A register that holds a lease, as its desktop knows it: the pack, the next number and the chain head. */
interface Desk { o: Pos; who: Actor; registerId: string; installId: string; leaseId: string; pack: Pack; seq: number; head: string }

const outletInput = (o: Pos, over: Record<string, unknown> = {}) => ({ id: o.outletId, name: 'Test Cafe', code: 'CAFE', address: '1 Test Road', fsaiNo: '12345678901234', taxTemplateId: o.templateId, offlineEnabled: true, ...over })

async function armDesk(o: Pos, who: Actor, registerId: string): Promise<Desk> {
  const installId = randomUUID()
  const leaseId = randomUUID()
  const a = (await api.armOffline(who, { registerId, installId, leaseId, lastSeq: 0 })) as { nextSeq: number; chainHead: string }
  const pack = await api.offlinePack(who, { leaseId })
  return { o, who, registerId, installId, leaseId, pack, seq: a.nextSeq, head: a.chainHead }
}

/** An outlet that bills offline, its menu, and a desktop for cashierA on register A with an open session. */
async function ready(over: Record<string, unknown> = {}, before?: (o: Pos, m: Menu) => Promise<void>) {
  const o = await pos()
  const m = await menu(o)
  await api.saveOutlet(o.admin, outletInput(o, over))
  await before?.(o, m)
  const session = (await till(o, o.cashierA, o.regA)).id
  const d = await armDesk(o, o.cashierA, o.regA)
  return { o, m, d, session }
}

/** The lines of a pick, as the desktop resolves them from its pack (Step b2). */
function resolve(pack: Pack, picks: Pick[]): EntryLine[] {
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

type Over = { discountBp?: number; issuedAt?: string; tenders?: Tender[]; channel?: 'dine_in' | 'takeaway'; tableId?: string | null; copies?: number; localToken?: number }

/** The next journal entry of a desktop; `d` moves on. Cash for the whole total unless tenders are given. */
function entry(d: Desk, picks: Pick[], over: Over = {}): Sent {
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
function seal(d: Desk, e: ChainEntry): Sent {
  const sent = { ...e, prevHash: d.head, hash: chainHash(d.head, e) }
  d.seq = e.seq + 1
  d.head = sent.hash
  return sent
}

const upload = async (d: Desk, bills: Sent[], who: Actor = d.who, installId = d.installId) =>
  (await api.uploadOffline(who, { leaseId: d.leaseId, installId, bills })) as Uploaded

const release = (d: Desk, lastPrintedSeq: number) => api.releaseOffline(d.o.managerA, { leaseId: d.leaseId, lastPrintedSeq, reason: 'the till computer was stolen' })

const billRow = async (id: string) => (await q<Record<string, any>>(sql`select * from pos_bills where id = ${id}`))[0]!
const flagsOf = async (id: string) => (await billRow(id)).offline_flags as string[]
const postingsOf = async (billId: string) => q<{ kind: string; status: string; code: string | null; id: string }>(
  sql`select id, source_kind as kind, status, exception_code as code from pos_postings where source_id = ${billId} order by source_kind`)
const counter = async (registerId: string) => Number((await q<{ v: number }>(sql`select coalesce(max(last_value), 0) as v from pos_series_counters where series = 'bill' and counter_key = ${registerId} and scope like 'E%'`))[0]!.v)
const count = async (table: 'pos_bills' | 'pos_orders' | 'pos_order_lines' | 'pos_checkouts' | 'pos_bill_lines' | 'pos_bill_taxes' | 'pos_tenders' | 'pos_prints' | 'pos_postings', tenant: string) =>
  Number((await q<{ n: number }>(sql`select count(*)::int as n from ${sql.identifier(table)} where institution_id = ${tenant}`))[0]!.n)
const counts = async (tenant: string) => Object.fromEntries(await Promise.all((['pos_bills', 'pos_orders', 'pos_order_lines', 'pos_checkouts', 'pos_bill_lines', 'pos_bill_taxes', 'pos_tenders', 'pos_prints', 'pos_postings'] as const)
  .map(async (t) => [t, await count(t, tenant)])))

const numberOf = (d: Desk, seq: number) => `${d.pack.outlet.seriesPrefix}${d.pack.register.seriesCode}E-${d.pack.fyShort}-${String(seq).padStart(6, '0')}`

test('three bills upload in order, number from the emergency series and post', async () => {
  const { o, m, d } = await ready()
  const got = await upload(d, [entry(d, [{ itemId: m.tea }]), entry(d, [{ itemId: m.cola, qty: 2 }]), entry(d, [{ comboId: m.combo }])])
  assert.equal(got.leaseStatus, 'active')
  assert.equal(got.lastSeq, 3)
  assert.deepEqual(got.accepted.map((a) => a.number), [1, 2, 3].map((n) => numberOf(d, n)))
  assert.match(got.accepted[0]!.number, /^PSAE-[0-9]{2,4}-000001$/)
  assert.deepEqual(got.accepted.map((a) => a.flags), [[], [], []])
  for (const a of got.accepted) assert.deepEqual((await postingsOf(a.id)).map((p) => [p.kind, p.status]), [['bill', 'posted']])
  const books = (await q<{ d: string; c: string }>(sql`select sum(debit_paise) as d, sum(credit_paise) as c from finance_journal_lines where institution_id = ${o.id}`))[0]!
  assert.ok(Number(books.d) > 0)
  assert.equal(books.d, books.c)
})

/** The rows of a bill that must match between the till and the server, without ids, numbers, times and lease columns. */
async function shape(billId: string, defaultTemplate: string) {
  const b = await billRow(billId)
  return {
    lines: await q(sql`select seq, menu_item_id, variant_id, name, hsn_sac, qty, unit_rate_paise, discount_bp, modifiers, combo_id, station_id, coalesce(tax_template_id, ${defaultTemplate}::uuid) as template, finance_item_id, item_rev from pos_order_lines where order_id = ${b.order_id} order by seq`),
    bill: await q(sql`select channel, table_code, issuer_name, issuer_gstin, issuer_address, issuer_state_code, fssai_no, place_of_supply, discount_bp, discount_paise, net_paise, tax_paise, rounding_paise, total_paise, bill_footer, hash_version, prices_include_tax, buyer_party_id from pos_bills where id = ${billId}`),
    billLines: await q(sql`select seq, name, detail, hsn_sac, qty_milli, rate_paise, discount_bp, taxable_paise, tax_template_id, finance_item_id, menu_amount_paise, discount_paise from pos_bill_lines where bill_id = ${billId} order by seq`),
    taxes: await q(sql`select template_id, component, rate_bp, taxable_paise, tax_paise from pos_bill_taxes where bill_id = ${billId} order by template_id, component`),
  }
}

/** The stored snapshot hash, computed again from the stored rows. */
async function recompute(billId: string) {
  const b = await billRow(billId)
  const lines = await q<Record<string, any>>(sql`select seq, name, hsn_sac, qty_milli, rate_paise, discount_bp, taxable_paise, tax_template_id, order_line_id, menu_amount_paise, discount_paise from pos_bill_lines where bill_id = ${billId} order by seq`)
  const taxes = await q<Record<string, any>>(sql`select t.template_id, t.component, t.rate_bp, t.taxable_paise, t.tax_paise from pos_bill_taxes t where t.bill_id = ${billId}`)
  return (order: string[]) => api.snapshotHash({ number: b.number, businessDate: (b.business_date instanceof Date ? b.business_date.toISOString().slice(0, 10) : String(b.business_date)), draft: {
    lines: lines.map((l) => ({ seq: l.seq, name: l.name, hsnSac: l.hsn_sac, qtyMilli: Number(l.qty_milli), ratePaise: Number(l.rate_paise), discountBp: l.discount_bp, taxablePaise: Number(l.taxable_paise), taxTemplateId: l.tax_template_id, orderLineId: l.order_line_id, menuAmountPaise: Number(l.menu_amount_paise), discountPaise: Number(l.discount_paise) })),
    taxes: order.map((key) => taxes.find((t) => t.template_id + t.component === key)!).map((t) => ({ templateId: t.template_id, component: t.component, rateBp: t.rate_bp, taxablePaise: Number(t.taxable_paise), taxPaise: Number(t.tax_paise) })),
    netPaise: Number(b.net_paise), taxPaise: Number(b.tax_paise), roundingPaise: Number(b.rounding_paise), totalPaise: Number(b.total_paise), pricesIncludeTax: b.prices_include_tax, buyer: null,
    issuer: { name: b.issuer_name, gstin: b.issuer_gstin, fssai: b.fssai_no, stateCode: b.issuer_state_code, address: b.issuer_address },
  } as never })
}

for (const inclusive of [false, true]) {
  test(`an offline bill is stored as the same bill online, ${inclusive ? 'inclusive' : 'exclusive'} prices`, async () => {
    let toast = ''
    const { o, m, d } = await ready({ pricesIncludeTax: inclusive, approvalThresholdPaise: 1_000_000 }, async (o) => {
      toast = await idOf(api.saveItem(o.admin, { code: 'TOAST', name: 'Toast', category: 'Mains', pricePaise: inclusive ? 3300 : 3333, stationId: o.kit }))
    })
    // Prices with tax are whole rupees; 12.5% then leaves a paisa over on seven of one.
    const bp = inclusive ? 1250 : 1000
    const picks: Pick[] = [{ itemId: toast, qty: 7 }, { itemId: m.burger, variantId: m.large, modifierIds: [m.cheese] }, { comboId: m.combo }]
    const ord = await order(o, o.cashierA, picks)
    const disc = (await api.applyDiscount(o.cashierA, { orderId: ord.id, expectedVersion: ord.version, discountBp: bp })) as { version: number }
    const online = await sell(o, o.cashierA, { id: ord.id, version: disc.version })
    const e = entry(d, picks, { discountBp: bp })
    assert.ok(e.lines.some((l) => l.billLines.length === 2), 'the discount splits a line')
    const [sent] = (await upload(d, [e])).accepted
    assert.deepEqual(sent!.flags, [])
    // No ticket reached the server, so the till's lines count as sent (D2398).
    const kot = await q<{ kot_sent: boolean }>(sql`select kot_sent from pos_order_lines where order_id = ${(await billRow(sent!.id)).order_id}`)
    assert.ok(kot.every((l) => l.kot_sent))
    assert.deepEqual(await shape(sent!.id, o.templateId), await shape(online.billId, o.templateId))
    const stored = (await billRow(sent!.id)).snapshot_hash as string
    const again = await recompute(sent!.id)
    assert.equal(again(e.taxes.map((t) => t.templateId + t.component)), stored)
  })
}

test('a replay returns the same numbers and adds nothing', async () => {
  const { o, m, d } = await ready()
  const bills = [entry(d, [{ itemId: m.tea }]), entry(d, [{ itemId: m.cola }])]
  const first = await upload(d, bills)
  const before = await counts(o.id)
  const second = await upload(d, bills)
  assert.deepEqual(second.accepted.map((a) => [a.id, a.number, a.replayed]), first.accepted.map((a) => [a.id, a.number, true]))
  assert.deepEqual(await counts(o.id), before)
  assert.equal(await counter(o.regA), 2)
  // The same id with another content is not a replay.
  await assert.rejects(upload(d, [{ ...bills[0]!, hash: 'c'.repeat(64) }]), is('bad_state'))
})

test('out of order is refused', async () => {
  const { m, d, o } = await ready()
  entry(d, [{ itemId: m.tea }])
  await assert.rejects(upload(d, [entry(d, [{ itemId: m.tea }])]), is('offline_out_of_order'))
  assert.equal(await counter(o.regA), 0)
})

test('a changed menu is flagged, not refused', async () => {
  const { o, m, d } = await ready()
  const [same] = (await upload(d, [entry(d, [{ itemId: m.tea }])])).accepted
  assert.deepEqual(same!.flags, [])
  await api.saveItem(o.admin, { id: m.tea, code: 'TEA', name: 'Tea', category: 'Drinks', pricePaise: 12000, stationId: o.kit })
  const e = entry(d, [{ itemId: m.tea }])
  const [later] = (await upload(d, [e])).accepted
  assert.deepEqual(later!.flags, ['menu_changed'])
  assert.equal(Number((await billRow(later!.id)).total_paise), e.totals.totalPaise)
})

test('a reused UPI reference is stored with a suffix and flagged', async () => {
  const { o, m, d } = await ready()
  const upi = (total: number): Tender[] => [{ method: 'upi', amountPaise: total, changePaise: 0, reference: 'UPI123456' }]
  const teaTotal = entry({ ...d }, [{ itemId: m.tea }]).totals.totalPaise
  await sell(o, o.cashierA, await order(o, o.cashierA, [{ itemId: m.tea }]), [{ method: 'upi', reference: 'UPI123456' }])
  await till(o, o.cashierB, o.regB)
  const b = await armDesk(o, o.cashierB, o.regB)
  const [a1] = (await upload(d, [entry(d, [{ itemId: m.tea }], { tenders: upi(teaTotal) })])).accepted
  const [b1] = (await upload(b, [entry(b, [{ itemId: m.tea }], { tenders: upi(teaTotal) })])).accepted
  assert.deepEqual([a1!.flags, b1!.flags], [['duplicate_reference'], ['duplicate_reference']])
  const refs = (await q<{ reference: string }>(sql`select reference from pos_tenders where institution_id = ${o.id} and method = 'upi' order by reference`)).map((r) => r.reference)
  assert.deepEqual(refs, ['UPI123456', `UPI123456/A${d.pack.seriesScope}-1-1`, `UPI123456/B${b.pack.seriesScope}-1-1`])

  const cards: Tender[] = [
    { method: 'card', amountPaise: 500, changePaise: 0, reference: '4111111111111111' },
    { method: 'card', amountPaise: teaTotal - 500, changePaise: 0, reference: '4012888888881881' },
  ]
  const [two] = (await upload(d, [entry(d, [{ itemId: m.tea }], { tenders: cards })])).accepted
  assert.deepEqual(two!.flags, ['reference_masked'])
  const masked = (await q<{ reference: string }>(sql`select reference from pos_tenders where bill_id = ${two!.id} order by reference`)).map((r) => r.reference)
  assert.deepEqual(masked, [`MASKED/A${d.pack.seriesScope}-2-1`, `MASKED/A${d.pack.seriesScope}-2-2`])
})

test('a tampered entry is flagged chain_broken', async () => {
  const { m, d } = await ready()
  const e = entry(d, [{ itemId: m.tea }])
  const [a] = (await upload(d, [{ ...e, localToken: e.localToken + 1 }])).accepted
  assert.deepEqual(a!.flags, ['chain_broken'])
  // An entry that does not follow the last one stored is broken too, even with its own hash right.
  d.head = 'd'.repeat(64)
  const [b] = (await upload(d, [entry(d, [{ itemId: m.tea }])])).accepted
  assert.deepEqual(b!.flags, ['chain_broken'])
})

test('a rounding setting changed during the outage', async () => {
  const { o, m, d } = await ready()
  const e = entry(d, [{ itemId: m.cola }])
  assert.equal(e.totals.totalPaise, 5300)
  await updateSettings(o.admin, { roundInvoices: false })
  const [a] = (await upload(d, [e])).accepted
  assert.ok(a!.flags.includes('tax_differs'))
  const [p] = await postingsOf(a!.id)
  assert.deepEqual([p!.status, p!.code], ['exception', 'snapshot_mismatch'])
  await updateSettings(o.admin, { roundInvoices: true })
  assert.equal(((await api.retryPosting(o.managerA, { postingId: p!.id })) as { state: string }).state, 'posted')
})

test('an entry the books cannot hold is refused before anything is stored', async () => {
  const { o, m, d } = await ready()
  const spoils: [string, (e: Sent) => Sent][] = [
    ['tender_mismatch', (e) => ({ ...e, tenders: [{ ...e.tenders[0]!, amountPaise: e.tenders[0]!.amountPaise - 1 }] })],
    ['bad_tender', (e) => ({ ...e, tenders: [{ ...e.tenders[0]!, method: 'upi' }] })],
    ['bad_state', (e) => ({ ...e, totals: { ...e.totals, netPaise: e.totals.netPaise + 1 } })],
  ]
  const before = await counts(o.id)
  for (const [want, spoil] of spoils) {
    const desk = { ...d }
    const first = entry(desk, [{ itemId: m.tea }])
    await assert.rejects(upload(desk, [first, spoil(entry(desk, [{ itemId: m.tea }]))]), is(want), want)
  }
  assert.deepEqual(await counts(o.id), before)
  assert.equal(await counter(o.regA), 0)
})

test('after release every number the lost PC may hold is accepted', async () => {
  const { o, m, d } = await ready()
  await release(d, 2)
  const old = [1, 2, 3, 4].map(() => entry(d, [{ itemId: m.tea }]))
  const got = await upload(d, old)
  assert.equal(got.leaseStatus, 'released')
  assert.deepEqual(got.accepted.map((a) => a.flags), [['late'], ['late'], ['late'], ['late']])
  d.seq = 501
  await assert.rejects(upload(d, [entry(d, [{ itemId: m.tea }])]), is('lease_closed'))
  const next = await armDesk(o, o.cashierA, o.regA)
  assert.equal(next.seq, 501)
  const [a] = (await upload(next, [entry(next, [{ itemId: m.tea }])])).accepted
  assert.equal(a!.number, numberOf(next, 501))
  assert.deepEqual(a!.flags, [])
})

test('a late bill after the count is marked, and the count does not move', async () => {
  const { o, m, d, session } = await ready()
  await release(d, 0)
  await api.countSession(o.cashierA, { sessionId: session, countedCashPaise: 0 })
  const before = (await q(sql`select counted_cash_paise, expected_cash_paise, variance_paise from pos_sessions where id = ${session}`))[0]
  const [a] = (await upload(d, [entry(d, [{ itemId: m.tea }])])).accepted
  assert.deepEqual(a!.flags, ['late', 'after_count'])
  assert.deepEqual((await q(sql`select counted_cash_paise, expected_cash_paise, variance_paise from pos_sessions where id = ${session}`))[0], before)
})

test('only the holder or a manager, from the same install', async () => {
  const { o, m, d } = await ready()
  const e = entry(d, [{ itemId: m.tea }])
  await assert.rejects(upload(d, [e], o.cashierB), is('forbidden'))
  await assert.rejects(upload(d, [e], o.cashierA, randomUUID()), is('forbidden'))
  const [a] = (await upload(d, [e], o.managerA)).accepted
  assert.equal((await billRow(a!.id)).issued_by, o.cashierA.id)
})

test('a cleared FSSAI number holds the queue until it is back', async () => {
  const { o, m, d } = await ready()
  const e = entry(d, [{ itemId: m.tea }])
  await q(sql`update pos_outlets set fssai_no = null where id = ${o.outletId}`)
  await assert.rejects(upload(d, [e]), is('outlet_not_ready'))
  await q(sql`update pos_outlets set fssai_no = '12345678901234' where id = ${o.outletId}`)
  assert.equal((await upload(d, [e])).accepted.length, 1)
})

/** Hold a lease's row, start the calls one behind the other, then let go: they run in that order. */
async function queued<T>(leaseId: string, calls: (() => Promise<T>)[]): Promise<Promise<T>[]> {
  let letGo = () => {}
  const held = new Promise<void>((r) => { letGo = r })
  let locked = () => {}
  const isLocked = new Promise<void>((r) => { locked = r })
  const holder = authDb.transaction(async (tx) => {
    await tx.execute(sql`select 1 from pos_offline_leases where id = ${leaseId} for update`)
    locked()
    await held
  })
  await isLocked
  const out: Promise<T>[] = []
  try {
    for (const [i, call] of calls.entries()) {
      out.push(call())
      out[i]!.catch(() => {})
      await waitingOn('%pos_offline_leases%for update%', i + 1)
    }
  } finally {
    letGo()
    await holder
  }
  return out
}

test('two uploads of the same next bills at once store them once', async () => {
  const { o, m, d } = await ready()
  const bills = [entry(d, [{ itemId: m.tea }]), entry(d, [{ itemId: m.cola }])]
  const [a, b] = await Promise.all(await queued(d.leaseId, [() => upload(d, bills), () => upload(d, bills, o.managerA)]))
  assert.deepEqual(a!.accepted.map((x) => x.replayed ?? false), [false, false])
  assert.deepEqual(b!.accepted.map((x) => x.replayed ?? false), [true, true])
  assert.deepEqual(b!.accepted.map((x) => x.number), a!.accepted.map((x) => x.number))
  assert.equal(await count('pos_bills', o.id), 2)
  assert.equal(await counter(o.regA), 2)
})

test('an upload and a release at once, in both orders', async () => {
  for (const uploadFirst of [true, false]) {
    const { o, m, d } = await ready()
    const e = entry(d, [{ itemId: m.tea }])
    const run = { upload: () => upload(d, [e]) as Promise<unknown>, release: () => release(d, 1) as Promise<unknown> }
    const got = await Promise.all(await queued(d.leaseId, uploadFirst ? [run.upload, run.release] : [run.release, run.upload]))
    const sent = got[uploadFirst ? 0 : 1] as Uploaded
    assert.deepEqual(sent.accepted.map((a) => a.flags), [uploadFirst ? [] : ['late']])
    assert.equal(sent.leaseStatus, uploadFirst ? 'active' : 'released')
    const lost = Number((await q<{ n: number }>(sql`select count(*)::int as n from pos_offline_lost where lease_id = ${d.leaseId}`))[0]!.n)
    assert.equal(lost, 500)
    assert.equal(await counter(o.regA), uploadFirst ? 501 : 500)
    assert.equal(await count('pos_bills', o.id), 1)
  }
})

test('end after upload closes the lease, then count works and holds the offline cash', async () => {
  const { o, m, d, session } = await ready()
  const e = entry(d, [{ itemId: m.tea }])
  await upload(d, [e])
  await api.endOffline(o.cashierA, { leaseId: d.leaseId, installId: d.installId, lastSeq: 1 })
  await assert.rejects(upload(d, [entry(d, [{ itemId: m.tea }])]), is('lease_closed'))
  // A replay of what is stored is still answered.
  assert.equal((await upload(d, [e])).accepted[0]!.replayed, true)
  const counted = (await api.countSession(o.cashierA, { sessionId: session, countedCashPaise: e.totals.totalPaise })) as { expectedCashPaise: number; variancePaise: number }
  assert.deepEqual([counted.expectedCashPaise, counted.variancePaise], [e.totals.totalPaise, 0])
})

/** `ready` with a store, stock received yesterday, and recipes on a burger variant and on the cheese modifier. */
async function stocked(recipes = true) {
  let store = ''
  let paneer = ''
  let cheese = ''
  const r = await ready({}, async (o, m) => {
    store = await idOf(createWarehouse(o.admin, { code: 'KST', name: 'Kitchen store' }))
    const cogs = await idOf(createAccount(o.admin, { code: '5901', name: 'Food cost', type: 'expense' }))
    const waste = await idOf(createAccount(o.admin, { code: '5902', name: 'Wastage', type: 'expense' }))
    await api.saveOutlet(o.admin, outletInput(o, { warehouseId: store, cogsAccountId: cogs, wastageAccountId: waste }))
    paneer = await idOf(createItem(o.admin, { code: 'PANEER', name: 'Paneer', uom: 'Kg', nature: 'stock' }))
    cheese = await idOf(createItem(o.admin, { code: 'CHEESE', name: 'Cheese', uom: 'Kg', nature: 'stock' }))
    const day = (await q<{ d: string }>(sql`select ((now() at time zone 'Asia/Kolkata')::date - 1)::text as d`))[0]!.d
    await createStockEntry(o.admin, { kind: 'receipt', postingDate: day, submit: true, lines: [paneer, cheese].map((itemId) => ({ itemId, qty: '5', rate: '300', toWarehouseId: store })) })
    if (recipes) {
      await api.saveRecipe(o.managerA, { targetKind: 'variant', targetId: m.large, lines: [{ financeItemId: paneer, qty: '150', uom: 'g' }] })
      await api.saveRecipe(o.managerA, { targetKind: 'modifier', targetId: m.cheese, lines: [{ financeItemId: cheese, qty: '30', uom: 'g' }] })
    }
  })
  const bin = async (item: string) => Number((await q<{ q: string }>(sql`select qty_milli as q from finance_stock_bins where item_id = ${item} and warehouse_id = ${store}`))[0]?.q ?? 0)
  return { ...r, store, paneer, cheese, bin }
}

const consumed = async (billId: string) => q(sql`select finance_item_id, qty_milli from pos_bill_consumption where bill_id = ${billId} order by finance_item_id`)

test('an offline bill takes the same ingredients out of stock', async () => {
  const { o, m, d, paneer, bin } = await stocked()
  const picks: Pick[] = [{ itemId: m.burger, variantId: m.large, modifierIds: [m.cheese], qty: 2 }]
  const online = await sell(o, o.cashierA, await order(o, o.cashierA, picks))
  const [a] = (await upload(d, [entry(d, picks)])).accepted
  assert.equal((await consumed(a!.id)).length, 2)
  assert.deepEqual(await consumed(a!.id), await consumed(online.billId))
  assert.deepEqual((await postingsOf(a!.id)).map((p) => [p.kind, p.status]), [['bill', 'posted'], ['consumption', 'posted']])
  assert.equal(await bin(paneer), 4400)
})

test('pos_series_gaps on the emergency scope is empty after a full upload', async () => {
  const { o, m, d } = await ready()
  await upload(d, [entry(d, [{ itemId: m.tea }]), entry(d, [{ itemId: m.tea }])])
  const gaps = await withTenant(o.id, async (tx) => (await tx.execute(sql`select * from pos_series_gaps(${o.outletId}::uuid, 'bill', ${d.pack.seriesScope}, ${o.regA}::uuid)`)).rows)
  assert.deepEqual(gaps, [])
})

async function credit(o: Pos, billId: string, restock: boolean) {
  const lines = (await q<{ id: string; q: number }>(sql`select id, qty_milli as q from pos_bill_lines where bill_id = ${billId} order by seq`)).map((l) => ({ billLineId: l.id, qtyMilli: Number(l.q) }))
  const a = (await api.requestApproval(o.cashierA, { kind: 'credit', targetId: billId, reason: 'guest complaint', lines })) as { approvalId: string }
  await api.decideApproval(o.managerA, { approvalId: a.approvalId, decision: 'approve' })
  return (await api.createCredit(o.cashierA, { billId, lines, reason: 'guest complaint about the dish', approvalId: a.approvalId, refundMethod: 'cash', restock })) as { number: string }
}

test('a full credit note on an offline bill takes the normal credit series', async () => {
  const { o, m, d } = await ready()
  const [a] = (await upload(d, [entry(d, [{ itemId: m.tea }])])).accepted
  const c = await credit(o, a!.id, false)
  assert.equal(c.number, `PSAC-${d.pack.fyShort}-000001`)
})

test('the golden entry is accepted', async () => {
  const golden = JSON.parse(readFileSync(new URL('./fixtures/offline-entry.json', import.meta.url), 'utf8')) as Sent
  assert.deepEqual(api.entrySchema.parse(golden), golden)
  assert.equal(entryProblem(golden), null)
  assert.equal(chainHash(golden.prevHash, golden), golden.hash)
  assert.equal(golden.prevHash, GENESIS)
  const { d } = await ready({ approvalThresholdPaise: 1_000_000 })
  const [a] = (await upload(d, [golden])).accepted
  assert.deepEqual([...a!.flags].sort(), ['clock_skew', 'item_inactive', 'menu_changed', 'tax_differs'])
})

test('a closed outlet still receives its bills', async () => {
  const { o, m, d, session } = await ready()
  const e = entry(d, [{ itemId: m.tea }])
  await release(d, 1)
  await api.countSession(o.cashierA, { sessionId: session, countedCashPaise: 0 })
  await api.closeSession(o.cashierA, { sessionId: session })
  await q(sql`update pos_outlets set active = false where id = ${o.outletId}`)
  const [a] = (await upload(d, [e])).accepted
  assert.deepEqual(a!.flags, ['late', 'after_count'])
})

test('a bill of a closed month waits and then posts on a date', async () => {
  const { o, m, d, session } = await ready()
  const t = new Date()
  const prev = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() - 1, 10))
  const day = prev.toISOString().slice(0, 10)
  await q(sql`update pos_sessions set business_date = ${day} where id = ${session}`)
  await closePeriod(o.admin, { year: prev.getUTCFullYear(), month: prev.getUTCMonth() + 1, override: true, overrideReason: 'closing for the offline upload test' })
  const [a] = (await upload(d, [entry(d, [{ itemId: m.tea }])])).accepted
  const [p] = await postingsOf(a!.id)
  assert.deepEqual([p!.status, p!.code], ['exception', 'period_closed'])
  const today = (await q<{ d: string }>(sql`select (now() at time zone 'Asia/Kolkata')::date::text as d`))[0]!.d
  assert.equal(((await api.retryOnDate(o.admin, { postingId: p!.id, date: today, reason: 'books reopened by the CA' })) as { state: string }).state, 'posted')
  const after = (await q<{ number: string; d: string }>(sql`select number, business_date::text as d from pos_bills where id = ${a!.id}`))[0]!
  assert.deepEqual([after.number, after.d], [a!.number, day])
})

test('a sale already counted off the shelf is flagged', async () => {
  const { o, m, d, paneer } = await stocked()
  const before = entry(d, [{ itemId: m.tea }], { issuedAt: new Date(Date.now() - 60_000).toISOString() })
  const [a] = (await upload(d, [before])).accepted
  assert.deepEqual(a!.flags, [])
  const sold = entry(d, [{ itemId: m.burger, variantId: m.large }], { issuedAt: new Date(Date.now() - 60_000).toISOString() })
  await api.countStock(o.managerA, { lines: [{ financeItemId: paneer, qty: '4.7' }] })
  const [b] = (await upload(d, [sold])).accepted
  assert.deepEqual(b!.flags, ['stock_counted'])
})

test('the printed time is kept', async () => {
  const { o, m, d } = await ready()
  const then = new Date(Date.now() - 2 * 86_400_000).toISOString()
  const [a] = (await upload(d, [entry(d, [{ itemId: m.tea }], { issuedAt: then })])).accepted
  assert.deepEqual(a!.flags, ['clock_skew'])
  const row = await billRow(a!.id)
  assert.equal(new Date(row.offline_issued_at).toISOString(), then)
  assert.ok(Date.now() - new Date(row.issued_at).getTime() < 60_000)
  assert.equal(((await api.printReceipt(o.cashierA, { billId: a!.id })) as { issuedAt: string }).issuedAt, then)
  // NEW-2097: a time before the lease, or ahead of the server, is not taken as the issue time either.
  const [ahead] = (await upload(d, [entry(d, [{ itemId: m.tea }], { issuedAt: new Date(Date.now() + 3_600_000).toISOString() })])).accepted
  assert.deepEqual(ahead!.flags, ['clock_skew'])
})

test('a credit note with restock works on an offline bill', async () => {
  const { o, m, d, paneer, bin } = await stocked()
  const [a] = (await upload(d, [entry(d, [{ itemId: m.burger, variantId: m.large }])])).accepted
  assert.equal(await bin(paneer), 4850)
  await credit(o, a!.id, true)
  assert.equal(await bin(paneer), 5000)
})

test('a sold-out item, a discount over the limit and printed copies are recorded', async () => {
  const { o, m, d } = await ready({ maxDiscountBp: 500 })
  const e = entry(d, [{ itemId: m.tea }], { discountBp: 1000, copies: 2, channel: 'dine_in', tableId: o.tables.T1 })
  await q(sql`update pos_menu_items set active = false where id = ${m.tea}`)
  const [a] = (await upload(d, [e])).accepted
  assert.deepEqual(a!.flags, ['menu_changed', 'item_inactive', 'discount_over_limit'])
  assert.equal((await q(sql`select copy_no from pos_prints where subject_id = ${a!.id}`)).length, 2)
  assert.equal((await billRow(a!.id)).table_code, 'T1')
  // A table of another outlet is not a table here.
  const bad = entry(d, [{ itemId: m.cola }], { channel: 'dine_in', tableId: randomUUID() })
  await assert.rejects(upload(d, [bad]), is('bad_state'))
})
