import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { chainHash, entryProblem, GENESIS, looksLikeCard, MAX_UNSYNCED, type ChainEntry } from './offline'

const golden = () => JSON.parse(readFileSync(new URL('../modules/pos/fixtures/offline-entry.json', import.meta.url), 'utf8')) as ChainEntry & { prevHash: string; hash: string }

test('MAX_UNSYNCED is 500', () => assert.equal(MAX_UNSYNCED, 500))

test('chainHash is stable and sensitive', () => {
  const e = golden()
  assert.equal(e.prevHash, GENESIS)
  assert.equal(chainHash(e.prevHash, e), e.hash)
  const changed = (spoil: (x: ReturnType<typeof golden>) => void) => { const x = golden(); spoil(x); return chainHash(x.prevHash, x) }
  assert.notEqual(changed((x) => { x.tenders[0]!.amountPaise++ }), e.hash)
  assert.notEqual(changed((x) => { x.lines[0]!.billLines[0]!.taxablePaise++ }), e.hash)
  assert.notEqual(changed((x) => { x.lines.find((l) => l.modifiers.length)!.modifiers[0]!.deltaPaise++ }), e.hash)
  assert.notEqual(changed((x) => { x.pricesIncludeTax = !x.pricesIncludeTax }), e.hash)
  assert.notEqual(chainHash('1'.repeat(64), e), e.hash)
  assert.equal(changed((x) => { x.copies = 3 }), e.hash)
})

test('entryProblem passes the golden entry and names each broken rule', () => {
  assert.equal(entryProblem(golden()), null)
  type E = ReturnType<typeof golden>
  const problem = (spoil: (x: E) => void) => { const x = golden(); spoil(x); return entryProblem(x) }
  const state: Record<string, (x: E) => void> = {
    seq: (x) => { x.seq = 0 }, seqHigh: (x) => { x.seq = 1_000_000 }, token: (x) => { x.localToken = 10_000 }, discount: (x) => { x.discountBp = 10_001 }, copies: (x) => { x.copies = 6 },
    table: (x) => { x.tableId = x.id }, noTable: (x) => { x.channel = 'dine_in' }, noLines: (x) => { x.lines = [] }, manyLines: (x) => { x.lines = Array.from({ length: 101 }, () => x.lines[0]!) },
    name: (x) => { x.lines[0]!.name = '  ' }, longName: (x) => { x.lines[0]!.name = 'x'.repeat(141) }, nul: (x) => { x.lines[0]!.name = 'a\u0000b' },
    detail: (x) => { x.lines[0]!.detail = 'x'.repeat(701) }, hsn: (x) => { x.lines[0]!.hsnSac = '99' }, qty: (x) => { x.lines[0]!.qty = 100 }, rate: (x) => { x.lines[0]!.ratePaise = 100_000_001 },
    modifiers: (x) => { x.lines[0]!.modifiers = Array.from({ length: 21 }, () => ({ groupId: x.id, modifierId: x.id, name: 'm', deltaPaise: 0 })) },
    fraction: (x) => { x.lines[0]!.itemRev = 1.5 }, unsafe: (x) => { x.lines[0]!.itemRev = 2 ** 60 },
    parts: (x) => { x.lines[0]!.billLines = [] }, partQty: (x) => { x.lines[0]!.billLines[0]!.qty++ }, partTaxable: (x) => { x.lines[0]!.billLines[0]!.ratePaise++ },
    negativeDiscount: (x) => { x.lines[0]!.billLines[0]!.discountPaise = -1 },
    net: (x) => { x.totals.netPaise++ }, tax: (x) => { x.totals.taxPaise++ }, lineDiscounts: (x) => { x.totals.discountPaise++ }, rounding: (x) => { x.totals.roundingPaise++ }, total: (x) => { x.totals.totalPaise = 0 },
  }
  for (const [name, spoil] of Object.entries(state)) assert.equal(problem(spoil), 'bad_state', name)
  const cash = (x: E) => x.tenders[0]!
  const tender: Record<string, (x: E) => void> = {
    none: (x) => { x.tenders = [] }, five: (x) => { x.tenders = Array.from({ length: 5 }, () => cash(x)) }, zero: (x) => { cash(x).amountPaise = 0 },
    changeAll: (x) => { cash(x).changePaise = cash(x).amountPaise }, cashReference: (x) => { cash(x).reference = 'ABCD' },
    upiNoReference: (x) => { cash(x).method = 'upi'; cash(x).changePaise = 0 }, badReference: (x) => { cash(x).method = 'upi'; cash(x).changePaise = 0; cash(x).reference = 'a b' },
    upiChange: (x) => { cash(x).method = 'upi'; cash(x).reference = 'UTR-1' },
    changeNotLast: (x) => { x.tenders.push({ method: 'cash', amountPaise: 100, changePaise: 0, reference: null }) },
    twice: (x) => { x.tenders = [{ method: 'upi', amountPaise: 1, changePaise: 0, reference: 'UTR-1' }, { method: 'upi', amountPaise: 2, changePaise: 0, reference: 'UTR-1' }] },
  }
  for (const [name, spoil] of Object.entries(tender)) assert.equal(problem(spoil), 'bad_tender', name)
  assert.equal(problem((x) => { cash(x).amountPaise++ }), 'tender_mismatch')
})

test('a card number is recognised', () => {
  assert.equal(looksLikeCard('4111 1111 1111 1111'), true)
  assert.equal(looksLikeCard('UTR-123456'), false)
})

test('a time the server would not read is refused before printing', () => {
  for (const issuedAt of ['2026-12-24T12:00:00+05:30', '2026-12-24 06:30:00', '2026-13-01T00:00:00.000Z', 'yesterday']) assert.equal(entryProblem({ ...golden(), issuedAt }), 'bad_state', issuedAt)
})

type Golden = ReturnType<typeof golden>
const verdict = (spoil: (x: Golden) => void) => { const x = golden(); spoil(x); return entryProblem(x) }
/** For values the types do not allow. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any

test('the tax rows must add up to the tax of the bill (NEW-2183)', () => {
  assert.equal(verdict((x) => { x.taxes[0]!.taxPaise++ }), 'bad_state')
})

test('entryProblem holds every limit the server and the database hold (NEW-2177)', () => {
  const state: Record<string, (x: Loose) => void> = {
    itemRevTooLarge: (x) => { x.lines[0].itemRev = 2 ** 31 },
    yearZero: (x) => { x.issuedAt = '0000-01-01T00:00:00.000Z' },
    thirtiethOfFebruary: (x) => { x.issuedAt = '2026-02-30T00:00:00.000Z' },
    hour24: (x) => { x.issuedAt = '2026-12-24T24:00:00.000Z' },
    notAsToIsoStringWrites: (x) => { x.issuedAt = '2026-12-24T06:30:00Z' },
    manyTaxRows: (x) => { x.taxes = [x.taxes[0], ...Array.from({ length: 400 }, () => ({ ...x.taxes[0], taxPaise: 0 }))] },
    unknownComponent: (x) => { x.taxes[0].component = 'tax' },
    notAUuid: (x) => { x.id = 'bill-1' },
    notARealUuid: (x) => { x.lines[0].menuItemId = '11111111-1111-1111-1111-111111111111' },
    comboGroupNotAUuid: (x) => { x.lines[0].comboGroup = 'group' },
    packHashInCapitals: (x) => { x.packHash = x.packHash.toUpperCase() },
    longModifierName: (x) => { x.lines.find((l: Loose) => l.modifiers.length).modifiers[0].name = 'x'.repeat(1001) },
    channel: (x) => { x.channel = 'delivery' },
    priceModeNotBoolean: (x) => { x.pricesIncludeTax = 'true' },
    extraKey: (x) => { x.note = 'no onion' },
    extraKeyInLine: (x) => { x.lines[0].note = 'no onion' },
    extraKeyInTotals: (x) => { x.totals.tip = 0 },
    extraKeyInTaxRow: (x) => { x.taxes[0].name = 'CGST' },
    missingKey: (x) => { delete x.copies },
    missingKeyInLine: (x) => { delete x.lines[0].detail },
    linesNotAList: (x) => { x.lines = 'none' },
    nullLine: (x) => { x.lines = [null] }, holeInLines: (x) => { delete x.lines[0] },
    numberAsName: (x) => { x.lines[0].name = 7 },
    badPrevHash: (x) => { x.prevHash = 'x' },
  }
  for (const [name, spoil] of Object.entries(state)) assert.equal(verdict(spoil), 'bad_state', name)
  const tender: Record<string, (x: Loose) => void> = {
    method: (x) => { x.tenders[0].method = 'cheque' }, extraKey: (x) => { x.tenders[0].tip = 0 }, notAList: (x) => { x.tenders = null }, nullTender: (x) => { x.tenders = [null] },
  }
  for (const [name, spoil] of Object.entries(tender)) assert.equal(verdict(spoil), 'bad_tender', name)
  // The till checks before it has chained the entry, and the server after.
  const bare: Loose = golden()
  delete bare.prevHash
  delete bare.hash
  assert.equal(entryProblem(bare), null)
  for (const nothing of [null, undefined, 1, 'x', [], {}] as Loose[]) assert.equal(entryProblem(nothing), 'bad_state', String(nothing))
})

test('400 tax rows pass and 401 do not', () => {
  const rows = (n: number) => verdict((x) => { x.taxes = [...x.taxes, ...Array.from({ length: n - x.taxes.length }, () => ({ ...x.taxes[0]!, taxPaise: 0 }))] })
  assert.equal(rows(400), null)
  assert.equal(rows(401), 'bad_state')
})

test('a year of other than four digits and the all-F UUID in capitals are refused before printing (NEW-2281)', () => {
  for (const issuedAt of ['+010000-01-01T00:00:00.000Z', '-000001-01-01T00:00:00.000Z']) assert.equal(verdict((x) => { x.issuedAt = issuedAt }), 'bad_state', issuedAt)
  assert.equal(verdict((x) => { x.lines[0]!.menuItemId = 'FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF' }), 'bad_state')
  assert.equal(verdict((x) => { x.lines[0]!.menuItemId = 'ffffffff-ffff-ffff-ffff-ffffffffffff' }), null)
  assert.equal(verdict((x) => { x.id = x.id.toUpperCase() }), null)
})
