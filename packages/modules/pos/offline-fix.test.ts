import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { authDb } from '@campusos/db'
import { billTotals } from '@campusos/money/bill'
import { entryProblem, type ChainEntry } from '@campusos/money/offline'
import * as api from './api'
import { pages } from './pages'
import { armDesk, entry, outletInput, ready, release, seal, upload, type Desk, type Pick, type Sent, type Tender } from './offline-support.test'
import { order, pos, sell, till, waitingOn } from './test-support.test'

// The fix round of P2-24b steps a1 to a4 (review P2-24b-a).

const is = (want: string) => (e: unknown) => (e as { code?: string }).code === want
// Raw database rows: each test reads the columns it names.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>
const q = async <T = Row>(query: ReturnType<typeof sql>) => (await authDb.execute(query)).rows as T[]
const flagsOf = async (d: Desk, e: Sent) => (await upload(d, [e])).accepted[0]!.flags

/** A journal entry whose lines were edited on the PC: totals, taxes, money and hash worked out again, the pack hash kept. */
function forge(d: Desk, e: Sent, spoil: (x: ChainEntry) => void, opts: { pricesIncludeTax?: boolean } = {}): Sent {
  const x = structuredClone(e) as ChainEntry
  spoil(x)
  const incl = opts.pricesIncludeTax ?? x.pricesIncludeTax
  const templates = d.pack.taxTemplates
  const t = billTotals({ lines: x.lines.map((l) => ({ qty: l.qty, ratePaise: l.ratePaise, taxTemplateId: l.taxTemplateId })), discountBp: x.discountBp,
    pricesIncludeTax: incl, roundInvoices: d.pack.roundInvoices, templates })
  x.lines.forEach((l, i) => { l.billLines = t.lines[i]!.billLines })
  Object.assign(x, { totals: t.totals, taxes: t.taxes, pricesIncludeTax: incl, tenders: [{ method: 'cash', amountPaise: t.totals.totalPaise, changePaise: 0, reference: null }] })
  d.head = e.prevHash
  return seal(d, x)
}

test('a line or a tax row that differs from an unchanged pack is flagged (NEW-2175)', async () => {
  const { m, d } = await ready()
  const spoils: [string, (x: ChainEntry) => void, { pricesIncludeTax?: boolean }?][] = [
    ['price', (x) => { x.lines[0]!.ratePaise = 100 }],
    ['name', (x) => { x.lines[0]!.name = 'Water' }],
    ['hsn', (x) => { x.lines[0]!.hsnSac = '2201' }],
    ['price mode', () => {}, { pricesIncludeTax: true }],
    ['modifier price', (x) => { const l = x.lines[1]!; l.ratePaise -= l.modifiers[0]!.deltaPaise; l.modifiers[0]!.deltaPaise = 0 }],
    ['a required part of a combo left out', (x) => { x.lines = x.lines.filter((l, i) => i !== x.lines.length - 1) }],
    ['unknown item', (x) => { x.lines[0]!.menuItemId = randomUUID() }],
  ]
  for (const [name, spoil, opts] of spoils) {
    const desk = { ...d }
    const honest = entry(desk, [{ itemId: m.tea }, { itemId: m.burger, variantId: m.large, modifierIds: [m.cheese] }, { comboId: m.combo }])
    const flags = await flagsOf(d, forge(desk, honest, spoil, opts))
    // An unknown item is also not an active one.
    assert.ok(flags.includes('entry_differs'), `${name}: ${flags}`)
    d.seq = desk.seq
    d.head = desk.head
  }
  // Tax rows that are not the pack's: CGST and SGST turned into IGST.
  const desk = { ...d }
  const honest = entry(desk, [{ itemId: m.tea }])
  const igst = { ...honest, taxes: [{ ...honest.taxes[0]!, component: 'igst', rateBp: 500, taxPaise: honest.totals.taxPaise }] }
  desk.head = honest.prevHash
  assert.deepEqual(await flagsOf(d, seal(desk, igst)), ['entry_differs'])
})

test('a tax class moved to an exempt one is flagged (NEW-2175)', async () => {
  let exempt = ''
  const { m, d } = await ready({}, async (o, m) => {
    exempt = (await q<{ id: string }>(sql`insert into finance_tax_templates (institution_id, name, treatment) values (${o.id}, 'Exempt goods', 'exempt') returning id`))[0]!.id
    await api.saveItem(o.admin, { id: m.cola, code: 'COLA', name: 'Cola', category: 'Drinks', pricePaise: 5000, stationId: o.bar, taxTemplateId: exempt })
  })
  const honest = entry(d, [{ itemId: m.tea }])
  const desk = { ...d, seq: honest.seq }
  assert.deepEqual(await flagsOf(d, forge(desk, honest, (x) => { x.lines[0]!.taxTemplateId = exempt })), ['entry_differs'])
})

test('honest bills, also with prices that include tax and a discount, get no flag (NEW-2175)', async () => {
  const { m, d } = await ready({ pricesIncludeTax: true, approvalThresholdPaise: 1_000_000 })
  const got = await upload(d, [entry(d, [{ comboId: m.combo, qty: 3 }, { itemId: m.tea, qty: 7 }, { itemId: m.burger, variantId: m.large, modifierIds: [m.cheese] }], { discountBp: 1250 }), entry(d, [{ comboId: m.combo }, { comboId: m.combo }])])
  assert.deepEqual(got.accepted.map((a) => a.flags), [[], []])
})

const upi = (amountPaise: number, reference: string): Tender => ({ method: 'upi', amountPaise, changePaise: 0, reference })

test('an ending is free in the outlet and among the other payments of the bill (NEW-2176)', async () => {
  const { o, m, d } = await ready()
  const scope = d.pack.seriesScope
  await till(o, o.cashierB, o.regB)
  const pay = async (reference: string) => sell(o, o.cashierB, await order(o, o.cashierB, [{ itemId: m.cola }]), [{ method: 'upi', reference }])
  await pay('PAID1')
  await pay(`PAID1/A${scope}-1-1`)
  await pay(`PAID1/A${scope}-1-1-2`)
  const references = async (billId: string) => (await q<{ r: string }>(sql`select reference as r from pos_tenders where bill_id = ${billId} order by amount_paise`)).map((x) => x.r)
  const first = (await upload(d, [entry(d, [{ itemId: m.tea }], { tenders: [upi(10500, 'PAID1')] })])).accepted[0]!
  assert.deepEqual(first.flags, ['duplicate_reference'])
  assert.deepEqual(await references(first.id), [`PAID1/A${scope}-1-1-3`])
  // Two payments, the second already the text the first would become: the first takes the next ending.
  const second = (await upload(d, [entry(d, [{ itemId: m.tea }], { tenders: [upi(5000, 'PAID1'), upi(5500, `PAID1/A${scope}-2-1`)] })])).accepted[0]!
  assert.deepEqual(await references(second.id), [`PAID1/A${scope}-2-1-2`, `PAID1/A${scope}-2-1`])
  // A card number is masked beside a payment that already has that text.
  const card = (amountPaise: number, reference: string): Tender => ({ method: 'card', amountPaise, changePaise: 0, reference })
  const third = (await upload(d, [entry(d, [{ itemId: m.tea }], { tenders: [card(5000, `MASKED/A${scope}-3-2`), card(5500, '4111111111111111')] })])).accepted[0]!
  assert.deepEqual(await references(third.id), [`MASKED/A${scope}-3-2`, `MASKED/A${scope}-3-2-2`])
  assert.deepEqual(third.flags, ['reference_masked'])
})

test('a bill printed more than 12 hours after the last renewal is flagged (NEW-2180)', async () => {
  const { m, d } = await ready()
  const renewed = async (hoursAgo: number) => q(sql`update pos_offline_leases set renewed_at = now() - make_interval(hours => ${hoursAgo}) where id = ${d.leaseId}`)
  await renewed(11)
  assert.deepEqual(await flagsOf(d, entry(d, [{ itemId: m.tea }])), [])
  await renewed(13)
  assert.deepEqual(await flagsOf(d, entry(d, [{ itemId: m.tea }])), ['past_limit'])
  await release(d, 2)
  assert.deepEqual(await flagsOf(d, entry(d, [{ itemId: m.tea }])), ['late', 'past_limit'])
})

test('a lease ended with too low a number can be released while its session is open (NEW-2178)', async () => {
  const { o, m, d } = await ready()
  const bills = [1, 2, 3, 4].map(() => entry(d, [{ itemId: m.tea }]))
  await upload(d, bills.slice(0, 3))
  await api.endOffline(o.cashierA, { leaseId: d.leaseId, installId: d.installId, lastSeq: 3 })
  await assert.rejects(upload(d, [bills[3]!]), is('lease_closed'))
  const page = pages.find((p) => p.path === '/offline')!
  const options = async () => ((await page.load(o.managerA, { url: new URL('http://x/offline'), params: {} } as never)) as { leaseOptions: { value: string }[] }).leaseOptions.map((x) => x.value)
  assert.deepEqual(await options(), [d.leaseId])
  await release(d, 4)
  // Still offered while it is the register's newest lease, for a number that was given too low (NEW-2714).
  assert.deepEqual(await options(), [d.leaseId])
  assert.deepEqual(await flagsOf(d, bills[3]!), ['late'])
  await assert.rejects(release(d, 4), is('lease_closed'))
  assert.equal((await armDesk(o, o.cashierA, o.regA)).seq, 505)
})

test('an ended lease is not released after a later lease, or after its session', async () => {
  const { o, m, d, session } = await ready()
  await upload(d, [entry(d, [{ itemId: m.tea }])])
  await api.endOffline(o.cashierA, { leaseId: d.leaseId, installId: d.installId, lastSeq: 1 })
  const next = await armDesk(o, o.cashierA, o.regA)
  await assert.rejects(release(d, 1), is('lease_closed'))
  await api.endOffline(o.cashierA, { leaseId: next.leaseId, installId: next.installId, lastSeq: 1 })
  await assert.rejects(release(d, 1), is('lease_closed'))
  await api.countSession(o.cashierA, { sessionId: session, countedCashPaise: 10500 })
  await assert.rejects(release(next, 1), is('lease_closed'))
  assert.equal((await q(sql`select 1 from pos_offline_lost where institution_id = ${o.id}`)).length, 0)
})

/** Hold the session row, start the calls one behind the other, then let go: they run in that order. */
async function behindSession(sessionId: string, calls: (() => Promise<unknown>)[]) {
  let letGo = () => {}
  const held = new Promise<void>((r) => { letGo = r })
  let locked = () => {}
  const isLocked = new Promise<void>((r) => { locked = r })
  const holder = authDb.transaction(async (tx) => {
    await tx.execute(sql`select 1 from pos_sessions where id = ${sessionId} for update`)
    locked()
    await held
  })
  await isLocked
  const made: Promise<unknown>[] = []
  try {
    for (const [i, call] of calls.entries()) {
      made.push(call())
      made[i]!.catch(() => {})
      await waitingOn('%pos_sessions%for no key update%', i + 1)
    }
  } finally {
    letGo()
    await holder
  }
  return Promise.allSettled(made)
}

test('a release of an ended lease and a new arm at once, in both orders', async () => {
  for (const releaseFirst of [true, false]) {
    const { o, d, session } = await ready()
    await api.endOffline(o.cashierA, { leaseId: d.leaseId, installId: d.installId, lastSeq: 0 })
    const calls = [() => release(d, 0), () => armDesk(o, o.cashierA, o.regA)]
    const got = await behindSession(session, releaseFirst ? calls : [...calls].reverse())
    if (releaseFirst) {
      assert.deepEqual(got.map((r) => r.status), ['fulfilled', 'fulfilled'])
      assert.equal((got[1] as PromiseFulfilledResult<Desk>).value.seq, 501)
    } else {
      assert.deepEqual(got.map((r) => r.status), ['fulfilled', 'rejected'])
      assert.ok(is('lease_closed')((got[1] as PromiseRejectedResult).reason))
    }
  }
})

test('a save without offlineEnabled leaves it as it is (NEW-2182)', async () => {
  const o = await pos()
  const enabled = async () => (await api.getOutlet(o.admin)).outlet.offlineEnabled
  const without = () => { const i: Record<string, unknown> = outletInput(o); delete i.offlineEnabled; return i }
  assert.equal(await enabled(), false)
  await api.saveOutlet(o.admin, outletInput(o))
  await api.saveOutlet(o.admin, without())
  assert.equal(await enabled(), true)
  // The page posts "false" for an unticked box.
  await api.saveOutlet(o.admin, outletInput(o, { offlineEnabled: 'false' }))
  assert.equal(await enabled(), false)
  await api.saveOutlet(o.admin, without())
  assert.equal(await enabled(), false)
})

/** The rollback written in the header of the migration, uncommented. */
function rollbackSql() {
  const text = readFileSync(new URL('./migrations/0006_offline_billing.sql', import.meta.url), 'utf8')
  const header = text.slice(0, text.indexOf('\nDO $$'))
  return header.split('\n').filter((l) => l.startsWith('--   ')).map((l) => l.slice(5)).join('\n')
}

test('the rollback of 0006 stops while offline bills exist (NEW-2182)', async () => {
  const { m, d } = await ready()
  await upload(d, [entry(d, [{ itemId: m.tea }])])
  // In a transaction that is always undone, so a rollback that does not stop harms nothing.
  await assert.rejects(authDb.transaction(async (tx) => {
    await tx.execute(sql.raw(rollbackSql()))
    throw new Error('the rollback ran')
  }), (e) => /offline bills, set-aside numbers or a live lease exist/.test(String((e as { cause?: unknown }).cause ?? e)))
})

/** Every place in a value, as a setter and the value there now. */
function places(v: unknown, out: { get: () => unknown; set: (x: unknown) => void; drop: () => void; add: () => void }[] = []) {
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>
    for (const k of Object.keys(o)) {
      out.push({ get: () => o[k], set: (x) => { o[k] = x }, drop: () => { delete o[k] }, add: () => { o[k + 'x'] = 1 } })
      places(o[k], out)
    }
  }
  return out
}

const HOSTILE: unknown[] = [null, true, 0, 1, -1, 2, 99, 100, 101, 2 ** 31 - 1, 2 ** 31, 2 ** 53 - 1, 1.5, 100_000_000, 100_000_001, 999_999, '', ' ', '\t', 'x', 'a\u0000b', '\ud800', '😀', 'x'.repeat(140), 'x'.repeat(701), 'x'.repeat(1001),
  'PAID1', '4111111111111111', 'a b', '9963', '11111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000', 'FFFFFFFF-FFFF-4FFF-8FFF-FFFFFFFFFFFF', 'A'.repeat(64), '0'.repeat(64),
  '0000-01-01T00:00:00.000Z', '0001-01-01T00:00:00.000Z', '9999-12-31T23:59:59.999Z', '2026-02-30T00:00:00.000Z', '2026-12-24T24:00:00.000Z', '2026-12-24T06:30:00.0000000001Z',
  'dine_in', 'takeaway', 'cash', 'upi', 'card', 'cgst', 'other', [], {}, [null]]

test('what passes entryProblem is stored, for random and hostile input (NEW-2177)', async () => {
  const { m, d, o } = await ready({ approvalThresholdPaise: 1_000_000 })
  const seed = Number(process.env.HOSTILE_SEED ?? Math.floor(Math.random() * 2 ** 31))
  let state = seed
  const rnd = (n: number) => { state = (state * 48271 + 11) % 2147483647; return state % n }
  const rounds = Number(process.env.HOSTILE_ROUNDS ?? 4000)
  let stored = 0
  let passed = 0
  const used = new Set<string>()
  for (let i = 0; i < rounds; i++) {
    const desk = { ...d }
    const two = rnd(3) === 0
    const honest = entry(desk, [{ itemId: m.tea, qty: 1 + rnd(3) }, { itemId: m.burger, variantId: m.large, modifierIds: [m.cheese] }, { comboId: m.combo }], {
      channel: rnd(2) ? 'takeaway' : 'dine_in' })
    if (honest.channel === 'dine_in') honest.tableId = o.tables.T1!
    if (two) honest.tenders = [upi(100, 'PAID1'), upi(honest.totals.totalPaise - 100, `R${i}-ref`)]
    const x = structuredClone(honest) as unknown as Record<string, unknown>
    delete x.prevHash
    delete x.hash
    for (let k = 1 + rnd(3); k > 0; k--) {
      const at = places(x)
      const p = at[rnd(at.length)]!
      const how = rnd(20)
      if (how === 0) p.drop()
      else if (how === 1) p.add()
      else if (how === 2) p.set(structuredClone(at[rnd(at.length)]!.get()))
      else p.set(structuredClone(HOSTILE[rnd(HOSTILE.length)]))
    }
    const e = x as unknown as ChainEntry
    if (entryProblem(e) !== null) continue
    passed++
    // A table of another outlet is the till's own check, against its pack.
    if (e.tableId !== null && e.tableId !== o.tables.T1) continue
    // The number is the journal's, not the entry's to choose.
    e.seq = desk.seq - 1
    if (entryProblem(e) !== null) continue
    // Two bills never share an id (the till draws it at random); a repeated one is another test's refusal.
    if (used.has(e.id.toLowerCase())) e.id = honest.id
    used.add(e.id.toLowerCase())
    d.seq = e.seq
    const sent = seal(d, e)
    const what = () => `HOSTILE_SEED=${seed}, round ${i}: ${JSON.stringify(sent)}`
    assert.ok(api.entrySchema.safeParse(sent).success, what())
    await upload(d, [sent]).catch((err) => { assert.fail(`${(err as Error).message} ${String((err as { cause?: unknown }).cause)} ${what()}`) })
    stored++
  }
  console.log(`hostile input: HOSTILE_SEED=${seed}, ${passed} passed entryProblem, ${stored} stored, of ${rounds}`)
  assert.ok(stored > 50, `only ${stored} of ${rounds} were stored`)
})

test('the largest entries that pass entryProblem are stored (NEW-2177)', async () => {
  const { o, m, d } = await ready({ approvalThresholdPaise: 1_000_000 })
  const big = Number.MAX_SAFE_INTEGER
  const extremes: ((x: ChainEntry) => void)[] = [
    (x) => { x.lines = Array.from({ length: 100 }, () => structuredClone(x.lines[0]!)); x.lines.forEach((l) => { l.name = '😀'.repeat(70); l.detail = 'क'.repeat(700); l.hsnSac = '99999999'; l.itemRev = 2_147_483_647 }) },
    (x) => { x.lines[0]!.modifiers = Array.from({ length: 20 }, () => ({ groupId: randomUUID(), modifierId: randomUUID(), name: 'm'.repeat(1000), deltaPaise: big })) },
    (x) => { x.taxes = [...x.taxes, ...Array.from({ length: 398 }, () => ({ templateId: randomUUID(), component: 'other', rateBp: 10_000, taxablePaise: big, taxPaise: 0 }))] },
    (x) => { x.lines[0]!.billLines[0]!.menuAmountPaise = big; x.lines[0]!.billLines[0]!.discountPaise = big - 1; x.totals.discountPaise = big - 1 },
    (x) => { x.issuedAt = '0001-01-01T00:00:00.000Z'; x.copies = 5; x.localToken = 9999; x.discountBp = 10_000 },
    (x) => { x.issuedAt = '9999-12-31T23:59:59.999Z'; x.lines[0]!.menuItemId = 'ffffffff-ffff-ffff-ffff-ffffffffffff'; x.lines[0]!.stationId = '00000000-0000-0000-0000-000000000000' },
  ]
  for (const [i, spoil] of extremes.entries()) {
    const honest = entry(d, [{ itemId: m.tea }])
    const x = structuredClone(honest) as ChainEntry
    spoil(x)
    // A hundred teas: the money has to add up for the check to pass.
    if (i === 0) {
      const t = billTotals({ lines: x.lines.map((l) => ({ qty: l.qty, ratePaise: l.ratePaise, taxTemplateId: l.taxTemplateId })), discountBp: 0, pricesIncludeTax: false, roundInvoices: true, templates: d.pack.taxTemplates })
      x.lines.forEach((l, k) => { l.billLines = t.lines[k]!.billLines })
      Object.assign(x, { totals: t.totals, taxes: t.taxes, tenders: [{ method: 'cash', amountPaise: t.totals.totalPaise, changePaise: 0, reference: null }] })
    }
    assert.equal(entryProblem(x), null, `extreme ${i}`)
    d.head = honest.prevHash
    d.seq = honest.seq
    await upload(d, [seal(d, x)])
  }
  assert.equal((await q(sql`select 1 from pos_bills where institution_id = ${o.id}`)).length, extremes.length)
})

// The last small fixes (review P2-24b-a-2).

test('a discount hidden, invented or moved on the menu amount is flagged (NEW-2278)', async () => {
  const { m, d } = await ready({ approvalThresholdPaise: 100 })
  const spoils: [string, number, (x: ChainEntry) => void][] = [
    // 50% off with every discount figure set to 0: the manager's limit would be passed unseen.
    ['hidden', 5000, (x) => { x.totals.discountPaise = 0; x.lines.forEach((l) => l.billLines.forEach((b) => { b.discountPaise = 0 })) }],
    ['invented', 0, (x) => { x.totals.discountPaise = 50; x.lines[0]!.billLines[0]!.discountPaise = 50 }],
    ['menu amount', 0, (x) => { x.lines[0]!.billLines[0]!.menuAmountPaise += 500 }],
  ]
  for (const [name, discountBp, spoil] of spoils) {
    const honest = entry(d, [{ itemId: m.tea }, { comboId: m.combo }], { discountBp })
    const x = structuredClone(honest) as ChainEntry
    spoil(x)
    d.head = honest.prevHash
    d.seq = honest.seq
    assert.deepEqual(await flagsOf(d, seal(d, x)), ['entry_differs'], name)
  }
})

test('a changed price mode is flagged when no figure changes with it (NEW-2175)', async () => {
  let exempt = ''
  const { m, d } = await ready({}, async (o, m) => {
    exempt = (await q<{ id: string }>(sql`insert into finance_tax_templates (institution_id, name, treatment) values (${o.id}, 'Exempt goods', 'exempt') returning id`))[0]!.id
    await api.saveItem(o.admin, { id: m.cola, code: 'COLA', name: 'Cola', category: 'Drinks', pricePaise: 5000, stationId: o.bar, taxTemplateId: exempt })
  })
  const honest = entry(d, [{ itemId: m.cola }])
  d.head = honest.prevHash
  d.seq = honest.seq
  // No tax and no discount: only the mode differs.
  assert.deepEqual(await flagsOf(d, seal(d, { ...honest, pricesIncludeTax: true })), ['entry_differs'])
})

test('honest bills on random menus get no flag (NEW-2278)', async () => {
  const seed = Number(process.env.MENU_SEED ?? Math.floor(Math.random() * 2 ** 31))
  let state = seed
  const rnd = (n: number) => { state = (state * 48271 + 11) % 2147483647; return state % n }
  const names = ['चाय', 'मसाला डोसा', 'Paneer, grilled', 'Rice (half)', 'Lassi, sweet, large', 'पनीर, टिक्का']
  for (const inclusive of [false, true, false, true]) {
    // Prices with tax are whole rupees.
    const price = () => (inclusive ? (20 + rnd(400)) * 100 : 1999 + rnd(40_000))
    const extra: Pick[] = []
    let combos: string[] = []
    const { d } = await ready({ pricesIncludeTax: inclusive, approvalThresholdPaise: 100_000_000 }, async (o) => {
      const id = async (p: Promise<unknown>) => ((await p) as { id: string }).id
      const groups = []
      for (const [name, minSelect] of [['Spice, level', 1], ['ऐड-ऑन', 0]] as const) {
        const groupId = await id(api.saveGroup(o.admin, { name, minSelect, maxSelect: 2 }))
        const mods = []
        for (const n of ['Extra, hot', 'घी']) mods.push(await id(api.saveModifier(o.admin, { groupId, name: n, deltaPaise: inclusive ? rnd(20) * 100 : rnd(2000) })))
        groups.push({ groupId, mods, minSelect })
      }
      const items: { itemId: string; variantId?: string; price: number; plain: boolean }[] = []
      for (let i = 0; i < 5; i++) {
        const pricePaise = price()
        const itemId = await id(api.saveItem(o.admin, { code: `R${i}`, name: `${names[rnd(names.length)]} ${i}`, category: 'Mains', pricePaise, stationId: rnd(2) ? o.kit : o.bar }))
        let variantId: string | undefined
        if (rnd(2)) for (const n of ['छोटा', 'Large, 500 ml']) variantId = await id(api.saveVariant(o.admin, { itemId, name: n, pricePaise: price() }))
        const linked = i < 3 ? groups.slice(0, 1 + rnd(2)) : []
        if (linked.length) await api.linkGroups(o.admin, { itemId, groupIds: linked.map((g) => g.groupId) })
        items.push({ itemId, variantId, price: pricePaise, plain: !linked.length })
        extra.push({ itemId, variantId, modifierIds: linked.flatMap((g) => (g.minSelect || rnd(2) ? g.mods.slice(0, 1 + rnd(2)) : [])) })
      }
      const [a, b] = items.filter((x) => x.plain)
      const sharePaise = (10 + rnd(90)) * 100
      combos = [await id(api.saveCombo(o.admin, { code: 'THALI', name: 'थाली, पूरी', pricePaise: 3 * sharePaise,
        components: [{ itemId: a!.itemId, variantId: a!.variantId, qty: 2, sharePaise: 2 * sharePaise }, { itemId: b!.itemId, variantId: b!.variantId, qty: 1, sharePaise }] }))]
    })
    const bills = Array.from({ length: 25 }, () => {
      const picks: Pick[] = Array.from({ length: 1 + rnd(4) }, () => (rnd(5) === 0 ? { comboId: combos[0]!, qty: 1 + rnd(3) } : { ...extra[rnd(extra.length)]!, qty: 1 + rnd(9) }))
      return entry(d, picks, { discountBp: rnd(2) ? 0 : 1 + rnd(1500) })
    })
    const got = await upload(d, bills)
    assert.deepEqual(got.accepted.map((a) => a.flags).filter((f) => f.length), [], `MENU_SEED=${seed}`)
  }
})

test('the release locks the session before the lease, so an end, a release and an arm cannot deadlock (NEW-2281)', async () => {
  const { o, d } = await ready()
  let letGo = () => {}
  const held = new Promise<void>((r) => { letGo = r })
  let locked = () => {}
  const isLocked = new Promise<void>((r) => { locked = r })
  // The end of the lease: it holds the lease row and nothing else.
  const ending = authDb.transaction(async (tx) => {
    await tx.execute(sql`update pos_offline_leases set status = 'closed', closed_at = now() where id = ${d.leaseId}`)
    locked()
    await held
  })
  await isLocked
  const made: Promise<unknown>[] = []
  try {
    for (const [i, call] of [() => release(d, 0), () => armDesk(o, o.cashierA, o.regA)].entries()) {
      made.push(call())
      made[i]!.catch(() => {})
      await waitingOn('%from pos\\_%update%', i + 1)
    }
  } finally {
    letGo()
    await ending
  }
  const got = await Promise.allSettled(made)
  assert.deepEqual(got.map((r) => (r.status === 'rejected' ? String((r.reason as { cause?: unknown }).cause ?? r.reason) : 'ok')), ['ok', 'ok'])
  assert.equal((got[1] as PromiseFulfilledResult<Desk>).value.seq, 501)
})

test('the rollback of 0006 stops while a lease is live (NEW-2281)', async () => {
  await ready()
  await assert.rejects(authDb.transaction(async (tx) => {
    await tx.execute(sql.raw(rollbackSql()))
    throw new Error('the rollback ran')
  }), (e) => /live lease/.test(String((e as { cause?: unknown }).cause ?? e)))
})

test('an ended lease is offered for release with its warning (NEW-2282)', async () => {
  const { o, d } = await ready()
  await api.endOffline(o.cashierA, { leaseId: d.leaseId, installId: d.installId, lastSeq: 0 })
  const page = pages.find((p) => p.path === '/offline')!
  const data = (await page.load(o.managerA, { url: new URL('http://x/offline'), params: {} } as never)) as { leaseOptions: { label: string }[] }
  assert.match(data.leaseOptions[0]!.label, /\(ended\): release only if its computer still shows unsent bills$/)
})
