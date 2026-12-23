import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { authDb, institutions, users, withTenant } from '@campusos/db'
import type { Role } from '@campusos/module-framework'
import {
  FinanceError,
  accountFor,
  addCurrency,
  applyAdvances,
  applyRules,
  createBankRule,
  bankAmount,
  deleteStatement,
  postFromLine,
  reverseEntry,
  statementLines,
  unmatchLine,
  createBankAccount,
  importStatement,
  parseCamt053,
  parseMt940,
  parseStatement,
  saveReceipt,
  setMapping,
  createAssetCategory,
  createItem,
  createParty,
  listAccounts,
  makeReturn,
  parseDecimal,
  receiptFromOrder,
  returnReceipt,
  saveInvoice,
  saveJournal,
  saveOrder,
  savePayment,
  submitOrder,
  submitReceipt,
  updateSettings,
  invoiceDetail,
  type Actor,
} from './api'
import { pages } from './pages'
import { specs } from './routes'
import { invoices, partyLedger, receipts, receiptLines, assetCategories, bankAccounts, bankStatements, bankStatementLines, lines as glLines } from './schema'
import { object, type Data } from './screens/screen-kit'

/** P2-30 cut 0: a decimal comma is refused (NEW-1569), and "today" is the institution's (NEW-1561). */

const institutionIds: string[] = []
async function books(timeZone?: string) {
  const slug = `fin-p230-${randomUUID()}`
  const [institution] = await authDb.insert(institutions).values({ slug, name: 'Comma College', allowedEmailDomains: [`${slug}.test`] }).returning({ id: institutions.id })
  const id = institution!.id
  institutionIds.push(id)
  const people = await authDb.insert(users).values(['institution_admin', 'accounts_staff', 'faculty'].map(role => ({ institutionId: id, email: `${role}@${slug}.test`, role: role as Role, name: role }))).returning({ id: users.id, role: users.role, email: users.email })
  const actors = people.map(person => ({ ...person, institutionId: id }) as Actor)
  await listAccounts(actors[0]!)
  if (timeZone) await updateSettings(actors[0]!, { timeZone })
  return { id, admin: actors[0]!, staff: actors[1]!, faculty: actors[2]! }
}
after(async () => { if (institutionIds.length) await authDb.delete(institutions).where(inArray(institutions.id, institutionIds)) })

const refused = (code: string) => (e: unknown) => {
  assert.ok(e instanceof FinanceError, `expected a FinanceError, got ${String(e)}`)
  assert.deepEqual([e.status, e.code], [400, code])
  return true
}

test('both finance parsers refuse a decimal comma and keep digit grouping', () => {
  for (const bad of ['12,50', '2,5', '12,34,56', '1,2345', ',500', '1,000,', '-2,5']) assert.equal(parseDecimal(bad, 4), null, bad)
  assert.equal(parseDecimal('1,234', 2), 123400)
  assert.equal(parseDecimal('1,00,000', 2), 10000000)
  assert.equal(parseDecimal('100,000.50', 2), 10000050)
  assert.equal(parseDecimal('₹ 2,500.00', 2), 250000)
  assert.equal(parseDecimal('-1,234.5', 2), -123450)
  // Bank files turn their own decimal comma into a point first.
  assert.equal(bankAmount('12,50'), 1250)
  assert.equal(bankAmount('1.234,56'), 123456)
})

test('a return line typed 2,5 is refused on an invoice and on a receipt, and nothing is saved', async () => {
  const b = await books()
  const party = await createParty(b.staff, { code: 'BOTH', name: 'Both', isCustomer: true, isSupplier: true })
  const service = await createItem(b.staff, { code: 'SERVICE', name: 'Service', nature: 'service' })
  const paper = await createItem(b.staff, { code: 'PAPER', name: 'Paper' })
  const toner = await createItem(b.staff, { code: 'TONER', name: 'Toner' })

  const bill = await saveInvoice(b.staff, { kind: 'sales', partyId: party.id, lines: [{ itemId: service.id, qty: '30', rate: '10' }, { itemId: service.id, description: 'more', qty: '30', rate: '10' }], submit: true })
  const [a, c] = (await invoiceDetail(b.admin, bill.id)).lines
  const credits = () => withTenant(b.id, (tx) => tx.select().from(invoices).where(eq(invoices.returnAgainst, bill.id)))
  await assert.rejects(makeReturn(b.staff, { invoiceId: bill.id, lines: [{ lineId: a!.id, qty: '1' }, { lineId: c!.id, qty: '2,5' }] }), refused('bad_qty'))
  await assert.rejects(makeReturn(b.staff, { invoiceId: bill.id, lines: [{ lineId: a!.id, qty: '2,5' }] }), refused('bad_qty'))
  assert.equal((await credits()).length, 0)

  const order = (await saveOrder(b.staff, { kind: 'purchase_order', partyId: party.id, lines: [{ itemId: paper.id, qty: '30', rate: '10' }, { itemId: toner.id, qty: '30', rate: '10' }] })) as { id: string }
  await submitOrder(b.staff, { orderId: order.id })
  const grn = (await receiptFromOrder(b.staff, { orderId: order.id })) as { id: string }
  await submitReceipt(b.staff, { receiptId: grn.id })
  const [x, y] = await withTenant(b.id, (tx) => tx.select().from(receiptLines).where(eq(receiptLines.receiptId, grn.id)))
  await assert.rejects(returnReceipt(b.staff, { receiptId: grn.id, lines: [{ lineId: x!.id, qty: '1' }, { lineId: y!.id, qty: '2,5' }] }), refused('bad_qty'))
  assert.equal((await withTenant(b.id, (tx) => tx.select().from(receipts).where(eq(receipts.returnAgainst, grn.id)))).length, 0)
})

test('2,5 in any field of an asset category is refused and nothing is saved', async () => {
  const b = await books()
  for (const fields of [
    { method: 'wdv', ratePercent: '10', lifeYears: '2,5' },
    { method: 'slm', lifeYears: '5', ratePercent: '2,5' },
    { method: 'slm', lifeYears: '5', residualPercent: '2,5' },
  ]) {
    await assert.rejects(createAssetCategory(b.admin, { name: 'Furniture', ...fields }), refused('bad_number'), JSON.stringify(fields))
  }
  assert.equal((await withTenant(b.id, (tx) => tx.select().from(assetCategories))).length, 0)
})

test('a journal exchange rate typed 83,25 is a 400', async () => {
  const b = await books()
  await addCurrency(b.admin, { code: 'USD', name: 'US dollar', minorUnits: 2 })
  const [bank, cash] = await withTenant(b.id, async (tx) => [await accountFor(tx, b.id, 'bank'), await accountFor(tx, b.id, 'cash')])
  await assert.rejects(
    saveJournal(b.staff, { memo: 'Dollars in', lines: [{ accountId: bank, debit: '8325', currency: 'USD', amountFc: '100', exchangeRate: '83,25' }, { accountId: cash, credit: '8325' }] }),
    refused('bad_rate'),
  )
})

const dayIn = (timeZone: string) => new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())

// The two zones are 25 hours apart, so their dates always differ: a UTC "today" is wrong for one of them.
for (const zone of ['Pacific/Kiritimati', 'Pacific/Pago_Pago']) {
  test(`screens, report ranges and advances use the day in ${zone}`, async () => {
    const b = await books(zone)
    const day = dayIn(zone)
    const load = (path: string, actor: Actor) => pages.find(page => page.path === path)!.load(actor, new Request(`https://college.test/m/finance${path}`)) as Promise<Data>
    const month = `${day.slice(0, 8)}01`

    for (const [path, actor] of [['/invoice/new', b.staff], ['/material-request/new', b.faculty]] as const) {
      const data = await load(path, actor)
      assert.deepEqual([data.from, data.to, data.on], [month, day, day], `${path} ${actor.role}`)
    }
    const invoiceForm = pages.find(page => page.path === '/invoice/new')!.sections(await load('/invoice/new', b.staff)).find(section => section.kind === 'form')!
    assert.equal(invoiceForm.kind === 'form' && invoiceForm.fields.find(field => field.name === 'postingDate')?.value, day)

    const route = specs.find(spec => spec.method === 'GET' && spec.path === '/reports/tds')!
    const report = object(await route.handler(b.staff, new Request('https://finance.internal/reports/tds')))
    assert.deepEqual([report.from, report.to], [month, day])

    const party = await createParty(b.staff, { code: 'BUYER', name: 'Buyer', isCustomer: true })
    const bank = await withTenant(b.id, (tx) => accountFor(tx, b.id, 'bank'))
    await savePayment(b.staff, { kind: 'receive', partyId: party.id, accountId: bank, amount: '500', submit: true })
    await saveInvoice(b.staff, { kind: 'sales', partyId: party.id, lines: [{ description: 'Hall hire', rate: '300' }], submit: true })
    await applyAdvances(b.staff, { partyId: party.id, side: 'receivable' })
    const applied = await withTenant(b.id, (tx) => tx.select().from(partyLedger).where(and(eq(partyLedger.partyId, party.id), eq(partyLedger.voucherType, 'advance_applied'))))
    assert.ok(applied.length > 0)
    assert.deepEqual([...new Set(applied.map(row => row.postingDate))], [day])
  })
}

test('a comma after a leading zero is not digit grouping (NEW-1596)', () => {
  for (const bad of ['0,500', '0,125', '00,500', '05,000', '-0,500']) assert.equal(parseDecimal(bad, 4), null, bad)
  assert.equal(parseDecimal('0', 2), 0)
  assert.equal(parseDecimal('0.5', 2), 50)
  assert.equal(parseDecimal('500', 2), 50000)
  assert.equal(bankAmount('0,500'), null)
  assert.equal(bankAmount('0,50'), 50)
})

test('bank amounts: what is read, what is refused (NEW-1598)', () => {
  const read: [string, number][] = [
    ['1,23,456.78', 12345678], ['+1,180.00', 118000], ['+500', 50000], ['1,180.00-', -118000], ['12,50-', -1250],
    ['-1,180.00', -118000], ['1,180.00 Dr', -118000], ['1,180.00Cr.', 118000], ['(500.00)', -50000], ['₹ 2,500.00', 250000],
    ['INR 1,00,000', 10000000], ['$1,234.50', 123450], ['€1.234,56', 123456], ['12,50', 1250], ['1.234,56', 123456],
  ]
  for (const [raw, paise] of read) assert.equal(bankAmount(raw), paise, raw)
  for (const bad of ['+12,50', '+1.234,56', '12,34,56', '1,2345', '--5', '+-5', 'abc']) assert.equal(bankAmount(bad), null, bad)
})

const HEAD = 'Txn Date,Narration,Withdrawal Amt,Deposit Amt,Closing Balance'

test('an unreadable row is named with its reason and never dropped silently (NEW-1598)', () => {
  const csv = [
    'Statement of account', '', HEAD,
    '01/10/2026,Good,,"1,180.00","1,180.00"',
    '02/10/2026,Plus comma,,"+12,50",',
    '',
    '03/10/2026,Bad debit,"12,34,56",5.00,',
    '04/10/2026,Blank cells,₹ -,"200.00",nonsense',
    '05/10/2026,Opening balance,-,,"1,380.00"',
    '06/10/2026,Nil debit,NIL,10.00,',
  ].join('\n')
  const p = parseStatement(Buffer.from(csv), 'oct.csv')
  assert.deepEqual(p.lines.map((l) => [l.description, l.depositPaise, l.balancePaise]), [['Good', 118000, 118000], ['Blank cells', 20000, null], ['Nil debit', 1000, null]])
  assert.deepEqual(p.skipped, [
    { row: 5, error: 'deposit "+12,50" is not an amount' },
    { row: 7, error: 'withdrawal "12,34,56" is not an amount' },
  ])
  assert.throws(() => parseStatement(Buffer.from(HEAD + '\n01/10/2026,Bad,,abc,'), 'bad.csv'), /Row 2: deposit "abc" is not an amount/)
  const signed = parseStatement(Buffer.from('Date;Description;Amount\n01.12.2026;Gutschrift;+12,50\n02.12.2026;Lastschrift;12,50-'), 'de.csv')
  assert.deepEqual(signed.lines.map((l) => [l.withdrawalPaise, l.depositPaise]), [[1250, 0]])
  assert.deepEqual(signed.skipped, [{ row: 2, error: 'amount "+12,50" is not an amount' }])
})

test('a number cell of a spreadsheet keeps its value and its row number', () => {
  const sheet = '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Date</t></is></c><c r="B1" t="inlineStr"><is><t>Description</t></is></c><c r="C1" t="inlineStr"><is><t>Deposit</t></is></c></row>'
    + '<row r="4"><c r="A4"><v>46296</v></c><c r="B4" t="inlineStr"><is><t>Float</t></is></c><c r="C4"><v>1180.5000000000002</v></c></row>'
    + '<row r="9"><c r="A9"><v>46297</v></c><c r="B9" t="inlineStr"><is><t>Odd</t></is></c><c r="C9"><v>1.0055</v></c></row>'
    + '<row r="10"><c r="A10"><v>46298</v></c><c r="B10" t="inlineStr"><is><t>Typed</t></is></c><c r="C10" t="n"><v>2360.0000000000005</v></c></row></sheetData></worksheet>'
  const p = parseStatement(zip('xl/worksheets/sheet1.xml', sheet), 'a.xlsx')
  assert.deepEqual(p.lines.map((l) => l.depositPaise), [118050, 236000])
  assert.deepEqual(p.skipped, [{ row: 9, error: 'deposit "1.0055" is not an amount' }])
})

/** One stored file in a zip: all that the workbook reader needs. */
function zip(name: string, text: string): Buffer {
  const data = Buffer.from(text), n = Buffer.from(name)
  const local = Buffer.alloc(30), dir = Buffer.alloc(46), end = Buffer.alloc(22)
  local.writeUInt32LE(0x04034b50, 0); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(n.length, 26)
  dir.writeUInt32LE(0x02014b50, 0); dir.writeUInt32LE(data.length, 20); dir.writeUInt32LE(data.length, 24); dir.writeUInt16LE(n.length, 28)
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 10); end.writeUInt32LE(46 + n.length, 12); end.writeUInt32LE(30 + n.length + data.length, 16)
  return Buffer.concat([local, n, data, dir, n, end])
}

test('MT940 and camt.053 amounts keep their own decimal mark, and an unreadable one fails by name', () => {
  const mt = (amount: string) => parseMt940(':20:S\n:60F:C261001INR1000,\n:61:2610011001C' + amount + 'NTRFNONREF\n:62F:C261002INR2180,00\n-')
  assert.equal(mt('1180,').lines[0]!.depositPaise, 118000)
  assert.equal(mt('1180,5').openingPaise, 100000)
  assert.throws(() => mt('1,180,00'), /could not be read: 2610011001C1,180,00/)
  const camt = (amount: string) => parseCamt053('<Stmt><Ntry><Amt Ccy="INR">' + amount + '</Amt><CdtDbtInd>CRDT</CdtDbtInd><BookgDt><Dt>2026-10-01</Dt></BookgDt></Ntry></Stmt>')
  assert.equal(camt('180.500').lines[0]!.depositPaise, 18050)
  assert.throws(() => camt('12,50'), /entry 1: amount "12,50" is not an amount/)
})

test('the import answer lists the rows left out and takes no closing balance after one', async () => {
  const b = await books()
  const ba = (await createBankAccount(b.admin, { bankName: 'State Bank', accountNumber: '1234567890', ifsc: 'SBIN0001234' })) as { id: string }
  const csv = HEAD + '\n01/10/2026,Good,,500.00,500.00\n02/10/2026,Bad,,"+12,50",512.50'
  const imp = (await importStatement(b.staff, { bankAccountId: ba.id, file: { name: 'oct.csv', type: 'text/csv', size: csv.length, base64: Buffer.from(csv).toString('base64') } })) as { lines: number; notice: string; skipped: unknown[] }
  assert.equal(imp.lines, 1)
  assert.deepEqual(imp.skipped, [{ row: 3, error: 'deposit "+12,50" is not an amount' }])
  assert.equal(imp.notice, '1 line(s) imported, 0 matched to the books. NOT imported: 1 row(s). Row 3: deposit "+12,50" is not an amount. Delete this statement and import the corrected file; if any of its lines is already matched or posted, import only the corrected row(s).')
  const closing = await withTenant(b.id, async (tx) => (await tx.select().from(bankStatements).where(eq(bankStatements.bankAccountId, ba.id)))[0]!.closingPaise)
  assert.equal(closing, null)
  // What the notice advises: the corrected row, imported on its own.
  const fixed = HEAD + '\n02/10/2026,Bad,,12.50,512.50'
  const again = (await importStatement(b.staff, { bankAccountId: ba.id, file: { name: 'fix.csv', type: 'text/csv', size: fixed.length, base64: Buffer.from(fixed).toString('base64') } })) as { lines: number }
  assert.equal(again.lines, 1)
})

test('a typed exchange rate is stored as parsed, and a bad one is a 400 (NEW-1597)', async () => {
  const b = await books()
  await addCurrency(b.admin, { code: 'USD', name: 'US dollar', minorUnits: 2 })
  const party = await createParty(b.staff, { code: 'BOTH', name: 'Both', isCustomer: true, isSupplier: true })
  const paper = await createItem(b.staff, { code: 'PAPER', name: 'Paper' })
  const bank = await withTenant(b.id, (tx) => accountFor(tx, b.id, 'bank'))
  const invoice = (exchangeRate: string) => saveInvoice(b.staff, { kind: 'sales', partyId: party.id, currency: 'USD', exchangeRate, lines: [{ description: 'Hire', rate: '10' }] })
  const order = (exchangeRate: string) => saveOrder(b.staff, { kind: 'purchase_order', partyId: party.id, currency: 'USD', exchangeRate, lines: [{ itemId: paper.id, qty: '1', rate: '10' }] })
  const receipt = (exchangeRate: string) => saveReceipt(b.staff, { kind: 'purchase_receipt', partyId: party.id, currency: 'USD', exchangeRate, lines: [{ itemId: paper.id, qty: '1', rate: '10' }] })
  const payment = (exchangeRate: string) => savePayment(b.staff, { kind: 'receive', partyId: party.id, accountId: bank, currency: 'USD', exchangeRate, amount: '10' })
  const stored = (table: 'finance_invoices' | 'finance_orders' | 'finance_receipts' | 'finance_payments', id: string) =>
    withTenant(b.id, async (tx) => ((await tx.execute(sql.raw('select exchange_rate from ' + table + " where id = '" + id + "'"))).rows[0] as { exchange_rate: string }).exchange_rate)

  for (const [table, make] of [['finance_invoices', invoice], ['finance_orders', order], ['finance_receipts', receipt], ['finance_payments', payment]] as const) {
    for (const [typed, kept] of [['1,083.25', '1083.2500000000'], ['₹83.25', '83.2500000000']] as const) {
      const made = (await make(typed)) as { id: string }
      assert.equal(await stored(table, made.id), kept, table + ' ' + typed)
    }
    for (const bad of ['83,25', '0', '-1', 'abc', '99999999999']) await assert.rejects(make(bad), refused('bad_rate'), table + ' ' + bad)
  }
  const [cash] = await withTenant(b.id, async (tx) => [await accountFor(tx, b.id, 'cash')])
  const journal = (exchangeRate: string) => saveJournal(b.staff, { memo: 'Dollars in', lines: [{ accountId: bank, debit: '8325', currency: 'USD', amountFc: '100', exchangeRate }, { accountId: cash, credit: '8325' }] })
  await journal('₹83.25')
  await assert.rejects(journal('99999999999'), refused('bad_rate'))
})

test('an asset category residual outside 0 to 100 percent is a 400 (NEW-1597)', async () => {
  const b = await books()
  for (const residualPercent of ['-5', '101', '99999999']) {
    await assert.rejects(createAssetCategory(b.admin, { name: 'Furniture', method: 'slm', lifeYears: '5', residualPercent }), refused('bad_number'), residualPercent)
  }
  await createAssetCategory(b.admin, { name: 'Furniture', method: 'slm', lifeYears: '5', residualPercent: '5' })
})

const upload = (csv: string, name = 'oct.csv') => ({ name, type: 'text/csv', size: csv.length, base64: Buffer.from(csv).toString('base64') })
const read = (csv: string) => parseStatement(Buffer.from(csv), 'oct.csv')
const money = (csv: string) => read(csv).lines.map((l) => [l.withdrawalPaise, l.depositPaise])

test('a lone three-decimal cell is refused, a placeholder is no amount (NEW-1599, NEW-1760)', () => {
  for (const bad of ['1.234', '0.500', '180.505']) assert.equal(bankAmount(bad), null, bad)
  for (const [raw, paise] of [['1.234,56', 123456], ['1.234.567', 123456700], ['1.234,5', 123450]] as const) assert.equal(bankAmount(raw), paise, raw)
  for (const none of ['NULL', 'N.A.', 'None', '.', '*', '_', '−', '0,000', '000,000.00', '0.000']) {
    assert.deepEqual(money(HEAD + '\n01/10/2026,Row,' + (none.includes(',') ? `"${none}"` : none) + ',500.00,'), [[0, 50000]], none)
  }
})

test('only D, Dr, Debit, C, Cr and Credit in a Type column set the side (NEW-1761)', () => {
  assert.deepEqual(money('Date,Description,Amount,Dr/Cr\n01/10/2026,a,500.00,DR\n02/10/2026,b,600.00,cr.'), [[50000, 0], [0, 60000]])
  assert.deepEqual(money('Date,Type,Description,Amount\n01/10/2026,Dr.,a,5\n02/10/2026,CREDIT,b,6\n03/10/2026,Debit,c,7\n04/10/2026,D,d,8'), [[500, 0], [0, 600], [700, 0], [800, 0]])
  assert.deepEqual(money('Date,Type,Description,Amount\n01/10/2026,NEFT,a,500.00 Dr\n02/10/2026,NEFT,b,500.00 Cr'), [[50000, 0], [0, 50000]])
  assert.deepEqual(money('Date,Type,Description,Amount\n01/10/2026,Card payment,a,-50.00\n02/10/2026,Cheque,b,-60.00\n03/10/2026,Direct credit,c,900.00\n04/10/2026,Direct debit,d,-5'), [[5000, 0], [6000, 0], [0, 90000], [500, 0]])
  // No amount in the file says its side, so a debit by another name is not guessed.
  const p = read('Date,Type,Description,Amount\n01/10/2026,Direct debit,a,5\n02/10/2026,Deposit,b,6')
  assert.deepEqual(p.lines.map((l) => l.depositPaise), [600])
  assert.deepEqual(p.skipped, [{ row: 2, error: 'type "Direct debit" is not Dr or Cr, and amount "5" has no sign' }])
})

test('a row whose date cannot be read is named when it holds an amount (NEW-1765)', () => {
  const p = read(HEAD + '\n01/10/2026,Good,,5.00,\n10/13/2026,American,,6.00,\n01 October 2026,Long,7.00,,\nTotal,,7.00,11.00,\nPage 1 of 2,,,,')
  assert.equal(p.lines.length, 1)
  assert.deepEqual(p.skipped, [{ row: 3, error: 'date "10/13/2026" is not a date' }, { row: 4, error: 'date "01 October 2026" is not a date' }])
})

test('a CSV row with more cells than the header is refused (NEW-1767)', () => {
  const p = read(HEAD + '\n01/10/2026,Good,,5.00,5.00\n02/10/2026,Shifted,,1,180.00,1180.00\n03/10/2026,Blank balance,,1,180.00,')
  assert.deepEqual(p.lines.map((l) => l.description), ['Good'])
  assert.deepEqual(p.skipped!.map((s) => s.row), [3, 4])
  assert.match(p.skipped![0]!.error, /more cells than the header/)
  // A bank that ends every line with a comma.
  assert.deepEqual(money(HEAD + '\n01/10/2026,a,,5.00,5.00,\n02/10/2026,b,,6.00,11.00,'), [[0, 500], [0, 600]])
})

test('an MT940 decimal point is read right or the file is refused by name (NEW-1766)', () => {
  const mt = (amount: string, open = '1000,') => parseMt940(':20:S\n:60F:C261001INR' + open + '\n:61:2610011001C' + amount + 'NTRFNONREF\n-')
  assert.equal(mt('1180.50').lines[0]!.depositPaise, 118050)
  assert.equal(mt('1180,', '1000.50').openingPaise, 100050)
  for (const bad of ['1.180,50', '1,180.00']) assert.throws(() => mt(bad), /could not be read: 2610011001C/, bad)
  assert.throws(() => mt('1180,', '1.000,50'), /balance could not be read: C261001INR1\.000,50/)
})

test('what was passed over is said in the notes (NEW-1768)', () => {
  assert.deepEqual(read(HEAD + '\n01/10/2026,a,,5.00,nonsense').notes, ['Row 2: balance "nonsense" could not be read and is left empty.'])
  const mt = parseMt940(':20:S\n:60F:C261001INR1,180,00\n:61:2610011001C0,00NTRFNONREF\n:61:2610011001C5,00NTRFNONREF\n-')
  assert.deepEqual([mt.lines.length, mt.openingPaise], [1, null])
  assert.deepEqual(mt.notes, ['A balance could not be read and is left empty: C261001INR1,180,00.', '1 entry(ies) of zero amount left out.'])
  const entry = (amt: string) => '<Ntry><Amt Ccy="INR">' + amt + '</Amt><CdtDbtInd>CRDT</CdtDbtInd><BookgDt><Dt>2026-10-01</Dt></BookgDt></Ntry>'
  const camt = parseCamt053('<BkToCstmrStmt><Stmt><Bal><Tp><CdOrPrtry><Cd>CLBD</Cd></CdOrPrtry></Tp><Amt>x</Amt></Bal>' + entry('0.00') + entry('5.00') + '</Stmt><Stmt>' + entry('6.00') + '</Stmt></BkToCstmrStmt>')
  assert.deepEqual(camt.lines.map((l) => l.depositPaise), [500])
  assert.deepEqual(camt.notes, [
    'NOT imported: 1 more statement(s) in this file; only the first was read.',
    'A balance could not be read and is left empty: x.',
    '1 entry(ies) of zero amount left out.',
  ])
})

test('the notice keeps its advice within what the screen shows (NEW-1764)', async () => {
  const b = await books()
  const ba = (await createBankAccount(b.admin, { bankName: 'State Bank', accountNumber: '1234567890', ifsc: 'SBIN0001234' })) as { id: string }
  const long = 'x'.repeat(400)
  const csv = [HEAD, `01/10/2026,Good,,5.00,${long}`, ...Array.from({ length: 7 }, () => `02/10/2026,Bad,,${long},`), ...Array.from({ length: 5 }, () => `03/10/2026,Ok,,1.00,${long}`)].join('\n')
  const imp = (await importStatement(b.staff, { bankAccountId: ba.id, file: upload(csv) })) as { notice: string; notes: string[] }
  assert.ok(imp.notice.length < 1000, String(imp.notice.length))
  assert.match(imp.notice, /Delete this statement and import the corrected file; if any of its lines is already matched or posted, import only the corrected row\(s\)\./)
  assert.match(imp.notice, /And 2 more\./)
  assert.equal(imp.notes.length, 6)
})

test('a typed rate with a comma and no point is refused (NEW-1763)', async () => {
  const b = await books()
  await addCurrency(b.admin, { code: 'USD', name: 'US dollar', minorUnits: 2 })
  const party = await createParty(b.staff, { code: 'BUYER', name: 'Buyer', isCustomer: true })
  const invoice = (exchangeRate: string) => saveInvoice(b.staff, { kind: 'sales', partyId: party.id, currency: 'USD', exchangeRate, lines: [{ description: 'Hire', rate: '10' }] })
  await assert.rejects(invoice('83,250'), refused('bad_rate'))
  await invoice('1,083.25')
})

test('a statement with a matched or posted line is not deleted (NEW-1762)', async () => {
  const b = await books()
  const ba = (await createBankAccount(b.admin, { bankName: 'State Bank', accountNumber: '1234567890', ifsc: 'SBIN0001234' })) as { id: string }
  const charges = await withTenant(b.id, (tx) => accountFor(tx, b.id, 'purchase_expense'))
  const imp = (await importStatement(b.staff, { bankAccountId: ba.id, file: upload(HEAD + '\n01/10/2026,Charges,11.80,,') })) as { id: string }
  const remove = () => deleteStatement(b.staff, { statementId: imp.id })
  const kept = (e: unknown) => {
    assert.ok(e instanceof FinanceError, String(e))
    assert.deepEqual([e.status, e.code], [409, 'finance_bank_statement_matched'])
    assert.match(e.message, /matched or posted/)
    return true
  }
  const [line] = await statementLines(b.staff, { bankAccountId: ba.id })
  const posted = (await postFromLine(b.staff, { lineId: line!.id, accountId: charges })) as { id: string }
  await assert.rejects(remove(), kept)
  const [matched] = await statementLines(b.staff, { bankAccountId: ba.id })
  await unmatchLine(b.staff, { lineId: line!.id })
  // Unmatched, but its entry is still in the books: a fresh import could post it twice.
  await assert.rejects(remove(), kept)
  await reverseEntry(b.admin, { entryId: posted.id, reason: 'posted in error' })

  // A match still in flight holds the line: the delete waits for it and then refuses.
  let racing!: Promise<unknown>
  await withTenant(b.id, async (tx) => {
    await tx.update(bankStatementLines).set({ status: 'matched', matchedLineId: matched!.matchedLineId, matchedAt: new Date() }).where(eq(bankStatementLines.id, line!.id))
    racing = assert.rejects(remove(), kept)
    await new Promise((done) => setTimeout(done, 300))
  })
  await racing
  await unmatchLine(b.staff, { lineId: line!.id })
  await remove()
  assert.equal((await statementLines(b.staff, { bankAccountId: ba.id })).length, 0)
})

/** Imports one CSV into a new bank account, so no column mapping is carried between header shapes. */
async function imported(b: Awaited<ReturnType<typeof books>>, csv: string) {
  const ba = (await createBankAccount(b.admin, { bankName: 'State Bank', accountNumber: String(Date.now()).slice(-9) + Math.floor(Math.random() * 1000), ifsc: 'SBIN0001234' })) as { id: string }
  const imp = (await importStatement(b.staff, { bankAccountId: ba.id, file: upload(csv) })) as { id: string; skipped: { row: number; error: string }[]; notes?: string[] }
  const lines = await statementLines(b.staff, { bankAccountId: ba.id })
  const st = await withTenant(b.id, async (tx) => (await tx.select().from(bankStatements).where(eq(bankStatements.id, imp.id)))[0]!)
  return { ba, ...imp, closing: st.closingPaise, lines: Object.fromEntries(lines.map((l) => [l.description, l.depositPaise - l.withdrawalPaise])) }
}
const typed = (...rows: string[]) => ['Date,Type,Description,Amount', ...rows.map((r) => '01/10/2026,' + r)].join('\n')

test('a Type word that does not say the side never becomes a deposit (NEW-1810)', async () => {
  const b = await books()
  const words = await imported(b, typed('DBIT,a,500.00', 'DB,b,500.00', 'DD,c,500.00', 'DR-NEFT,d,500.00', 'CRDT,e,6.00', 'Cr.,f,7.00', 'Deposit,g,8.00', 'Direct credit,h,9.00', 'Dividend,i,10.00',
    'Card payment,j,50.00', 'NEFT,k,50.00', 'Credit card payment,l,50.00', ',m,50.00', 'CR-NEFT,n,50.00', 'DD,o,500.00 Cr', 'DD,p,+500.00'))
  assert.deepEqual(words.lines, { a: -50000, b: -50000, e: 600, f: 700, g: 800, h: 900, i: 1000, o: 50000, p: 50000 })
  assert.deepEqual(words.skipped.map((s) => s.row), [4, 5, 11, 12, 13, 14, 15])
  assert.equal(words.skipped[0]!.error, 'type "DD" is not Dr or Cr, and amount "500.00" has no sign')
  // A negative behind a currency mark is a sign like any other. It makes the column signed, so it is a file of its own.
  assert.deepEqual((await imported(b, typed('NEFT,q,₹-500.00', 'Direct debit,r,₹-500.00'))).lines, { q: -50000, r: -50000 })
})

test('other cells of the amount column do not say the side of a debit (NEW-1810)', async () => {
  const b = await books()
  for (const [other, deposit] of [['NEFT,x,600.00 Cr', 60000], ['NEFT,x,+600.00', 60000], ['NEFT,x,-600.00', -60000], ['NEFT,x,-', undefined], ['NEFT,x,(computer generated)', undefined]] as const) {
    const r = await imported(b, typed('Direct debit,a,500.00', 'Deposit,b,1.00', other))
    assert.deepEqual([r.lines.a, r.lines.b], [undefined, 100], other)
    assert.equal(r.lines.x, deposit, other)
    assert.ok(r.skipped.some((s) => s.row === 2), other)
  }
  // A total without a date is not a signed amount of the file.
  const total = await imported(b, typed('NEFT,a,500.00', 'Deposit,b,1.00') + '\n,,Total,(501.00)')
  assert.deepEqual(total.lines, { b: 100 })
  assert.deepEqual(total.skipped.map((s) => s.row), [2])
  // A column with withdrawals written as negatives: what has no sign came in.
  const signed = await imported(b, typed('BACS,a,500.00', 'Card payment,b,-60.00'))
  assert.deepEqual(signed.lines, { a: 50000, b: -6000 })
})

test('a bank rule does not post a DBIT row as money in (NEW-1810)', async () => {
  const b = await books()
  const charges = await withTenant(b.id, (tx) => accountFor(tx, b.id, 'purchase_expense'))
  const r = await imported(b, typed('DBIT,Bank charge,500.00'))
  await createBankRule(b.staff, { contains: 'Bank charge', accountId: charges })
  await applyRules(b.staff, { bankAccountId: r.ba.id })
  const [posted] = await withTenant(b.id, (tx) => tx.select().from(glLines).where(eq(glLines.accountId, charges)))
  assert.deepEqual([posted!.debitPaise, posted!.creditPaise], [50000, 0])
})

test('a total with a digit in its date cell keeps the closing balance (NEW-1811)', async () => {
  const b = await books()
  for (const total of ['Total 1 rows', 'Total as on 31/10/2026', 'Marked rows 1']) {
    const r = await imported(b, HEAD + '\n01/10/2026,Good,,5.00,5.00\n' + total + ',,,5.00,')
    assert.deepEqual([r.skipped, r.closing], [[], 500], total)
  }
  for (const date of ['Thu 01 October 2026', 'October 1 2026', 'Sept 1, 26x', '01 Oct at 2026']) {
    const r = await imported(b, HEAD + '\n01/10/2026,Good,,5.00,5.00\n"' + date + '",Bad,,6.00,')
    assert.deepEqual(r.skipped.map((s) => s.row), [3], date)
  }
})

test('the wording for extra cells fits a missing heading, a trailing comma and a narration (NEW-1812)', () => {
  for (const csv of [
    'Date,Description,Amount\n01/10/2026,a,+5.00,REF1\n02/10/2026,b,+6.00,REF2',
    'Date,Description,Amount\n01/10/2026,a,+5.00\n02/10/2026,b,+6.00,',
    'Date,Amount,Description\n01/10/2026,+5.00,a\n02/10/2026,+6.00,fees, October',
  ]) {
    let error: string
    try { error = read(csv).skipped![0]!.error } catch (e) { error = (e as Error).message }
    assert.match(error, /it has more cells than the header; put quotes around a value with a comma, or give every column a heading/, csv)
  }
})

test('a line posted once and reversed does not stop the rules for the other lines (NEW-1813)', async () => {
  const b = await books()
  const charges = await withTenant(b.id, (tx) => accountFor(tx, b.id, 'purchase_expense'))
  const r = await imported(b, HEAD + '\n01/10/2026,Charges one,11.00,,\n02/10/2026,Charges two,12.00,,\n03/10/2026,Charges three,13.00,,')
  const [three, , one] = await statementLines(b.staff, { bankAccountId: r.ba.id })
  const reversed = (await postFromLine(b.staff, { lineId: one!.id, accountId: charges })) as { id: string }
  await unmatchLine(b.staff, { lineId: one!.id })
  await reverseEntry(b.admin, { entryId: reversed.id, reason: 'posted in error' })
  // Unmatched and still in the books: never posted again.
  await postFromLine(b.staff, { lineId: three!.id, accountId: charges })
  await unmatchLine(b.staff, { lineId: three!.id })
  await createBankRule(b.staff, { contains: 'Charges', accountId: charges })
  const done = (await applyRules(b.staff, { bankAccountId: r.ba.id })) as { posted: number; notice: string }
  assert.equal(done.posted, 1)
  assert.equal(done.notice, '1 line(s) posted by rule. 2 line(s) left: already posted from the statement once. Match them by hand or set them aside.')
  const booked = await withTenant(b.id, (tx) => tx.select().from(glLines).where(eq(glLines.accountId, charges)))
  // one, its reversal, three, and two by the rule.
  assert.equal(booked.length, 4)
})

// --- the side of an amount (NEW-1815 to NEW-1819) --------------------------------------
// One table, written by hand from the rule: where the side is not certain, the row is named and left out.

type Side = 'in' | 'out' | 'left'
const OUT_WORDS = ['D', 'DR', 'Dr.', 'DB', 'DBIT', 'Debit', 'Withdrawal']
const IN_WORDS = ['C', 'Cr', 'CRDT', 'Credit', 'Deposit', 'Direct credit', 'Cash deposit', 'Cheque deposit', 'Dividend']
const WORDS = [...OUT_WORDS, ...IN_WORDS, 'NEFT', '']

/** Imports one row for each case and says what became of it. The anchor rows keep the file from being empty. */
async function sides(b: Awaited<ReturnType<typeof books>>, header: string, anchors: string[], cases: { key: string; cells: (description: string) => string }[]) {
  const rows = cases.map((c, i) => '01/10/2026,' + c.cells('r' + i))
  const r = await imported(b, [header, ...rows, ...anchors.map((a) => '01/10/2026,' + a)].join('\n'))
  return Object.fromEntries(cases.map((c, i) => {
    const paise = r.lines['r' + i]
    if (paise === undefined) assert.ok(r.skipped.some((x) => x.row === i + 2), c.key + ' is neither stored nor named')
    else assert.equal(Math.abs(paise), 50000, c.key)
    return [c.key, paise === undefined ? 'left' : paise > 0 ? 'in' : 'out'] as [string, Side]
  }))
}

test('the side table: a Dr/Cr column (NEW-1815, NEW-1818)', async () => {
  const b = await books()
  //                 cell        debit word, credit word, unknown or empty
  const table: [string, Side, Side, Side][] = [
    ['500', 'out', 'in', 'left'],
    ['-500', 'out', 'left', 'out'],
    ['+500', 'out', 'in', 'in'],
    ['(500)', 'out', 'left', 'out'],
    ['500-', 'out', 'left', 'out'],
    ['500 Dr', 'out', 'left', 'out'],
    ['500 Cr', 'out', 'in', 'in'],
    ['-500 Dr', 'out', 'left', 'out'],
    ['(500 Dr)', 'out', 'left', 'out'],
  ]
  for (const [cell, out, into, none] of table) {
    const got = await sides(b, 'Date,Type,Description,Amount', ['CR,anchor,1.00'], WORDS.map((w) => ({ key: w, cells: (d) => w + ',' + d + ',' + cell })))
    assert.deepEqual(got, Object.fromEntries(WORDS.map((w) => [w, OUT_WORDS.includes(w) ? out : IN_WORDS.includes(w) ? into : none])), cell)
  }
  // In a column that writes money out as negative, a bare amount came in, unless the word reads as a debit.
  const words = ['NEFT', '', 'NEFT DR', 'Direct debit']
  const got = await sides(b, 'Date,Type,Description,Amount', ['DR,anchor,-1.00'], words.map((w) => ({ key: w, cells: (d) => w + ',' + d + ',500' })))
  assert.deepEqual(got, { NEFT: 'in', '': 'in', 'NEFT DR': 'left', 'Direct debit': 'left' })
  // A debit word beside a bare amount shows that bare amounts of this file can be debits, whatever another row's minus says.
  const mixed = await imported(b, typed('DR,a,500', 'Cheque deposit,b,-600', 'NEFT,c,500'))
  assert.deepEqual([mixed.lines, mixed.skipped.map((s) => s.row)], [{ a: -50000 }, [3, 4]])
})

test('the side table: one amount column and no side column (NEW-1816, NEW-1818)', async () => {
  const b = await books()
  const table: [string, Side][] = [['500', 'left'], ['-500', 'out'], ['+500', 'in'], ['(500)', 'out'], ['500-', 'out'], ['500 Dr', 'out'], ['500 Cr', 'in'], ['-500 Dr', 'out'], ['(500 Dr)', 'out']]
  for (const [cell, side] of table) {
    assert.deepEqual(await sides(b, 'Date,Description,Amount', ['anchor,+1.00'], [{ key: cell, cells: (d) => d + ',' + cell }]), { [cell]: side })
  }
  assert.deepEqual(await sides(b, 'Date,Description,Amount', ['anchor,-1.00'], [{ key: '500', cells: (d) => d + ',500' }]), { 500: 'in' })
  // Signs that contradict each other are no amount.
  for (const bad of ['-500.00 Cr', '(500.00) Cr', '(500.00 Cr)']) assert.equal(bankAmount(bad), null, bad)
  for (const debit of ['-500.00 Dr', '(500.00 Dr)', '500.00- Dr', '(-500.00)']) assert.equal(bankAmount(debit), -50000, debit)
})

test('the side table: a withdrawal and a deposit column (NEW-1818)', async () => {
  const b = await books()
  const table: [string, Side, Side][] = [
    ['500', 'out', 'in'],
    ['-500', 'left', 'left'],
    ['+500', 'out', 'in'],
    ['(500)', 'left', 'left'],
    ['500-', 'left', 'left'],
    ['500 Dr', 'out', 'left'],
    ['500 Cr', 'left', 'in'],
    ['-500 Dr', 'out', 'left'],
    ['(500 Dr)', 'out', 'left'],
  ]
  for (const [cell, withdrawal, deposit] of table) {
    const cases = WORDS.flatMap((w) => [
      { key: 'W ' + w, cells: (d: string) => w + ',' + d + ',' + cell + ',' },
      { key: 'D ' + w, cells: (d: string) => w + ',' + d + ',,' + cell },
    ])
    const got = await sides(b, 'Date,Type,Description,Withdrawal,Deposit', [',anchor out,1.00,', ',anchor in,,1.00'], cases)
    assert.deepEqual(got, Object.fromEntries(cases.map((c) => [c.key, c.key.startsWith('W') ? withdrawal : deposit])), cell)
  }
  // A column that writes every withdrawal with a minus says the side itself.
  const all = await imported(b, HEAD + '\n01/10/2026,a,-500.00,,\n02/10/2026,b,-6.00,,\n03/10/2026,c,,7.00,')
  assert.deepEqual([all.lines, all.skipped], [{ a: -50000, b: -600, c: 700 }, []])
})

test('the Dr/Cr column is found under the headings banks use, ahead of a Type column (NEW-1816, NEW-1819)', async () => {
  const b = await books()
  for (const h of ['Dr/Cr', 'D/C', 'Type', 'Debit/Credit', 'Credit/Debit', 'Credit/Debit Indicator', 'DR|CR', 'Dr./Cr.', 'Dr Cr', 'DrCr', 'Dr-Cr', 'C/D', 'Transaction Type', 'Txn Type']) {
    const r = await imported(b, 'Date,Description,Amount(INR),' + h + '\n01/10/2026,a,500.00,DR\n02/10/2026,b,600.00,CR')
    assert.deepEqual(r.lines, { a: -50000, b: 60000 }, h)
  }
  const both = await imported(b, 'Date,Type,Description,Amount,Dr/Cr\n01/10/2026,NEFT,a,500.00,DR\n02/10/2026,Deposit,b,600.00,DR')
  assert.deepEqual(both.lines, { a: -50000, b: -60000 })
  // A second Dr/Cr column, of the balance, changes nothing.
  const two = await imported(b, 'Date,Description,Amount,Dr / Cr,Balance,Dr / Cr\n01/10/2026,a,500.00,CR,900.00,DR')
  assert.deepEqual(two.lines, { a: 50000 })
  // Nor does a balance marker beside amounts that carry their own sign.
  const marked = await imported(b, 'Date,Description,Amount,Bal Ind\n01/10/2026,a,-500.00,DR\n02/10/2026,b,+600.00,DR')
  assert.deepEqual(marked.lines, { a: -50000, b: 60000 })
})

test('a column of Dr and Cr under an unknown heading is refused, and nothing is saved (NEW-1816)', async () => {
  const b = await books()
  const account = async () => (await createBankAccount(b.admin, { bankName: 'State Bank', accountNumber: String(Math.floor(Math.random() * 1e9)).padStart(9, '1'), ifsc: 'SBIN0001234' })) as { id: string }
  const saved = (id: string) => withTenant(b.id, async (tx) => (await tx.execute(sql`select csv_mapping from finance_bank_accounts where id = ${id}`)).rows[0]!.csv_mapping)
  const fresh = await account()
  for (const [csv, column] of [
    ['Date,Description,Amount,Indicator\n01/10/2026,a,500.00,DR\n02/10/2026,b,600.00,CR', /column "Indicator"/],
    ['Date,Description,Amount,\n01/10/2026,a,500.00,DR\n02/10/2026,b,600.00,CR', /column 4/],
    ['Date,Type,Description,Amount,Ind\n01/10/2026,Deposit,a,500.00,DR', /column "Ind"/],
  ] as const) {
    await assert.rejects(importStatement(b.staff, { bankAccountId: fresh.id, file: upload(csv) }), (e: Error) => column.test(e.message) && /"Dr Cr"/.test(e.message), csv)
  }
  assert.equal(await saved(fresh.id), null)
  // A guess saved before this fix took "Debit/Credit" for the withdrawals.
  const old = await account()
  await setMapping(b.staff, { bankAccountId: old.id, date: 'Date', description: 'Description', amount: 'Amount', withdrawal: 'Debit/Credit' })
  const file = upload('Date,Description,Amount,Debit/Credit\n01/10/2026,a,500.00,DR')
  await assert.rejects(importStatement(b.staff, { bankAccountId: old.id, file }), /column "Debit\/Credit".*"Dr Cr"/)
  await setMapping(b.staff, { bankAccountId: old.id, date: 'Date', description: 'Description', amount: 'Amount', drCr: 'Debit/Credit' })
  await importStatement(b.staff, { bankAccountId: old.id, file })
  assert.equal((await statementLines(b.staff, { bankAccountId: old.id }))[0]!.withdrawalPaise, 50000)
  // A Dr/Cr column that was set and is not in the file.
  await setMapping(b.staff, { bankAccountId: fresh.id, date: 'Date', description: 'Description', amount: 'Amount', drCr: 'Side' })
  await assert.rejects(importStatement(b.staff, { bankAccountId: fresh.id, file: upload('Date,Description,Amount\n01/10/2026,a,-5.00') }), /no column called "Side"/)
})

test('a refusal for the side says what to set (NEW-1819)', async () => {
  const b = await books()
  const ba = (await createBankAccount(b.admin, { bankName: 'State Bank', accountNumber: '1234567890', ifsc: 'SBIN0001234' })) as { id: string }
  await assert.rejects(importStatement(b.staff, { bankAccountId: ba.id, file: upload('Date,Description,Amount\n01/10/2026,a,500.00') }), /Row 2: amount "500.00" has no sign and no column says Dr or Cr.*"Dr Cr".*Deposit/)
  const imp = (await importStatement(b.staff, { bankAccountId: ba.id, file: upload('Date,Description,Amount\n01/10/2026,a,500.00\n02/10/2026,b,+1.00') })) as { notice: string }
  assert.match(imp.notice, /Save column mapping/)
})

test('the figures under an HDFC statement summary are not rows of the statement (NEW-1819)', async () => {
  const b = await books()
  for (const opening of ['100.00', '45000.00', '"1,45,000.00"']) {
    const r = await imported(b, 'Date,Narration,Debit Amount,Credit Amount,Closing Balance\n01/10/26,a,5.00,0.00,95.00\nSTATEMENT SUMMARY :-\nOpening Balance,Dr Count,Cr Count,Debits,Credits,Closing Bal\n' + opening + ',1,0,5.00,0.00,95.00')
    assert.deepEqual([r.lines, r.skipped, r.closing], [{ a: -500 }, [], 9500], opening)
  }
  // Between the transactions such a cell is still named.
  const r = await imported(b, HEAD + '\n01/10/2026,a,5.00,,\n31.12,b,6.00,,\n02/10/2026,c,7.00,,')
  assert.deepEqual(r.skipped.map((s) => s.row), [3])
  // A file whose dates cannot be read at all still says why.
  assert.throws(() => read(HEAD + '\n31.12,a,5.00,,'), /Row 2: date "31.12" is not a date/)
})

test('a camt.053 reversal entry is on the side it says (NEW-1817)', () => {
  const entry = (side: string, reversal: string) => parseCamt053('<Stmt><Ntry><Amt Ccy="INR">5.00</Amt>' + side + '<RvslInd>' + reversal + '</RvslInd><BookgDt><Dt>2026-10-01</Dt></BookgDt></Ntry></Stmt>')
  for (const [code, reversal, expected] of [['CRDT', 'false', [0, 500]], ['CRDT', 'true', [0, 500]], ['DBIT', 'false', [500, 0]], ['DBIT', 'true', [500, 0]]] as const) {
    const l = entry('<CdtDbtInd>' + code + '</CdtDbtInd>', reversal).lines[0]!
    assert.deepEqual([l.withdrawalPaise, l.depositPaise], expected, code + ' ' + reversal)
  }
  assert.throws(() => entry('', 'false'), /entry 1: it does not say whether it is a credit or a debit/)
})

// --- one candidate, and the balance decides (NEW-1860 to NEW-1866) ---------------------
// Each layout is imported with no saved mapping, with one a person set, and with the one main saved.

type Cols = Record<string, string>
type Want = Record<string, number> | RegExp
const csvOf = (header: string, rows: string[]) => [header, ...rows.map((r, i) => `0${i + 1}/10/2026,${r}`)].join('\n')

async function layout(b: Awaited<ReturnType<typeof books>>, csv: string, how: 'none' | 'person' | 'main', columns: Cols | undefined, want: Want, label: string) {
  const ba = (await createBankAccount(b.admin, { bankName: 'State Bank', accountNumber: String(Math.floor(Math.random() * 1e9)).padStart(9, '1'), ifsc: 'SBIN0001234' })) as { id: string }
  if (how === 'person') await setMapping(b.staff, { bankAccountId: ba.id, date: 'Date', description: 'Description', ...columns })
  // main saved its own guess, which has no date order: written straight to the table.
  if (how === 'main') await withTenant(b.id, (tx) => tx.update(bankAccounts).set({ csvMapping: { date: 'Date', description: 'Description', ...columns } }).where(eq(bankAccounts.id, ba.id)))
  const run = importStatement(b.staff, { bankAccountId: ba.id, file: upload(csv) })
  if (want instanceof RegExp) {
    await assert.rejects(run, (e: Error) => want.test(e.message) || assert.fail(label + ' ' + how + ': ' + e.message), label + ' ' + how)
    assert.equal((await statementLines(b.staff, { bankAccountId: ba.id })).length, 0, label)
  } else {
    await run.catch((e: Error) => assert.fail(label + ' ' + how + ': ' + e.message))
    const lines = await statementLines(b.staff, { bankAccountId: ba.id })
    assert.deepEqual(Object.fromEntries(lines.map((l) => [l.description, l.depositPaise - l.withdrawalPaise])), want, label + ' ' + how)
  }
}

test('the usual bank layouts import without a question', async () => {
  const b = await books()
  const want = { a: -50000, b: 60000 }
  const two = ['500.00,,9500.00', ',600.00,10100.00']
  const cases: [string, string, string[], Cols][] = [
    ['SBI', 'Txn Date,Value Date,Description,Ref No./Cheque No.,Debit,Credit,Balance', two.map((r, i) => `01/10/2026,${'ab'[i]},R,${r}`),
      { date: 'Txn Date', valueDate: 'Value Date', reference: 'Ref No./Cheque No.', withdrawal: 'Debit', deposit: 'Credit', balance: 'Balance' }],
    ['HDFC', 'Date,Narration,Chq./Ref.No.,Value Dt,Withdrawal Amt.,Deposit Amt.,Closing Balance', two.map((r, i) => `${'ab'[i]},R,01/10/2026,${r}`),
      { description: 'Narration', reference: 'Chq./Ref.No.', valueDate: 'Value Dt', withdrawal: 'Withdrawal Amt.', deposit: 'Deposit Amt.', balance: 'Closing Balance' }],
    ['ICICI', 'Value Date,Transaction Date,Cheque Number,Transaction Remarks,Withdrawal Amount (INR ),Deposit Amount (INR ),Balance (INR )', two.map((r, i) => `01/10/2026,R,${'ab'[i]},${r}`),
      { date: 'Transaction Date', valueDate: 'Value Date', reference: 'Cheque Number', description: 'Transaction Remarks', withdrawal: 'Withdrawal Amount (INR )', deposit: 'Deposit Amount (INR )', balance: 'Balance (INR )' }],
    ['Axis', 'Tran Date,CHQNO,PARTICULARS,DR,CR,BAL,SOL', two.map((r, i) => `R,${'ab'[i]},${r},1`),
      { date: 'Tran Date', reference: 'CHQNO', description: 'PARTICULARS', withdrawal: 'DR', deposit: 'CR' }],
    ['Kotak', 'Transaction Date,Value Date,Description,Chq / Ref No.,Amount,Dr / Cr,Balance,Dr / Cr', ['01/10/2026,a,R,500.00,DR,9500.00,CR', '01/10/2026,b,R,600.00,CR,10100.00,CR'],
      { date: 'Transaction Date', valueDate: 'Value Date', reference: 'Chq / Ref No.', amount: 'Amount', drCr: 'Dr / Cr', balance: 'Balance' }],
    ['Union', 'Date,Description,Withdrawal,Deposit,Balance', two.map((r, i) => `${'ab'[i]},${r}`), { withdrawal: 'Withdrawal', deposit: 'Deposit', balance: 'Balance' }],
  ]
  for (const [name, header, rows, columns] of cases) {
    for (const how of ['none', 'person', 'main'] as const) await layout(b, csvOf(header, rows), how, columns, want, name)
  }
})

test('the Dr/Cr column of the balance is never the side of the amount (NEW-1860)', async () => {
  const b = await books()
  const want = { a: -50000, b: 10000 }
  const after = 'Date,Description,Type,Amount,Balance,Dr/Cr'
  const rows = ['a,DR,500.00,900.00,CR', 'b,CR,100.00,1000.00,CR']
  await layout(b, csvOf(after, rows), 'none', undefined, want, 'Type')
  await layout(b, csvOf(after, rows), 'person', { amount: 'Amount', drCr: 'Type', balance: 'Balance' }, want, 'Type')
  await layout(b, csvOf(after, rows), 'main', { amount: 'Amount', drCr: 'Type', balance: 'Balance' }, want, 'Type')
  const words = csvOf('Date,Description,Transaction Type,Amount,Balance,Dr/Cr', ['a,Withdrawal,500.00,900.00,CR', 'b,Deposit,100.00,1000.00,CR'])
  await layout(b, words, 'none', undefined, want, 'Transaction Type')
  await layout(b, words, 'main', { amount: 'Amount', drCr: 'Dr/Cr', balance: 'Balance' }, want, 'Transaction Type')
  // No column says the amount's side: left out by name.
  const none = csvOf('Date,Description,Amount,Balance,Dr/Cr', ['a,500.00,900.00,CR', 'b,400.00,500.00,CR'])
  await layout(b, none, 'none', undefined, /amount "500.00" has no sign/, 'balance mark only')
  await layout(b, none, 'main', { amount: 'Amount', drCr: 'Dr/Cr', balance: 'Balance' }, /has no sign/, 'balance mark only')
  // Even set by a person, the balance's mark is refused.
  await layout(b, none, 'person', { amount: 'Amount', drCr: 'Dr/Cr', balance: 'Balance' }, /is the balance's own/, 'balance mark only')
  const before = csvOf('Date,Description,Balance,Dr/Cr,Amount,Dr/Cr', ['a,900.00,CR,500.00,DR', 'b,1000.00,CR,100.00,CR'])
  await layout(b, before, 'none', undefined, want, 'balance first')
  await layout(b, before, 'person', { amount: 'Amount', drCr: 'Dr/Cr', balance: 'Balance' }, want, 'balance first')
  await layout(b, before, 'main', { amount: 'Amount', drCr: 'Dr/Cr', balance: 'Balance' }, want, 'balance first')
})

test('a heading that names both sides is not taken as one of them (NEW-1861)', async () => {
  const b = await books()
  for (const h of ['Debit/Credit Amount', 'Withdrawal/Deposit', 'Amount (Debit/Credit)', 'Withdrawal (Dr)/Deposit (Cr)', 'Debits/Credits', 'Debit/Credit']) {
    const bare = csvOf('Date,Description,' + h, ['a,500.00', 'b,600.00'])
    await layout(b, bare, 'none', undefined, /names both money out and money in.*Amount/, h)
    await layout(b, bare, 'main', { withdrawal: h }, /names both/, h)
    await layout(b, bare, 'person', { amount: h }, /has no sign/, h)
    await layout(b, csvOf('Date,Description,' + h, ['a,-500.00', 'b,+600.00']), 'person', { amount: h }, { a: -50000, b: 60000 }, h)
  }
})

test('two columns for one role are named, and none is taken (R1)', async () => {
  const b = await books()
  const balances = csvOf('Date,Description,Withdrawal,Deposit,Available Balance,Ledger Balance', ['a,500.00,,1.00,9500.00'])
  await layout(b, balances, 'none', undefined, /"Available Balance" and "Ledger Balance"/, 'two balances')
  await layout(b, balances, 'main', { withdrawal: 'Withdrawal', deposit: 'Deposit', balance: 'Available Balance' }, /"Available Balance" and "Ledger Balance"/, 'two balances')
  await layout(b, balances, 'person', { withdrawal: 'Withdrawal', deposit: 'Deposit', balance: 'Ledger Balance' }, { a: -50000 }, 'two balances')
  await layout(b, csvOf('Date,Description,Amount,Withdrawal,Deposit', ['a,+5.00,5.00,']), 'none', undefined, /"Amount" and "Withdrawal"/, 'amount and two')
  await layout(b, csvOf('Date,Description,Withdrawal,Debit Card,Deposit', ['a,5.00,1234,']), 'none', undefined, /"Withdrawal" and "Debit Card"/, 'two withdrawals')
  await layout(b, csvOf('Date,Description,Amount,Dr/Cr,D/C', ['a,5.00,DR,CR']), 'none', undefined, /"Dr\/Cr" and "D\/C"/, 'two sides')
  await layout(b, csvOf('Date,Description,Type,Amount,Dr/Cr', ['a,Deposit,5.00,DR']), 'none', undefined, /"Dr\/Cr" and "Type"/, 'two sides')
  await layout(b, csvOf('Date,Description,Amount,Amount', ['a,+5.00,+6.00']), 'person', { amount: 'Amount' }, /two columns are headed "Amount"/, 'same heading')
})

test('a saved column that is not in the file, and a lone deposit column beside DR (NEW-1862, NEW-1863)', async () => {
  const b = await books()
  const file = csvOf('Date,Description,Withdrawal,Deposit', ['a,500.00,', 'b,,6.00'])
  await layout(b, file, 'person', { withdrawal: 'Debit', deposit: 'Deposit' }, /no column called "Debit"/, 'missing')
  await layout(b, file, 'person', { withdrawal: 'Withdrawal', deposit: 'Deposit', balance: 'Bal' }, /no column called "Bal"/, 'missing')
  const marked = csvOf('Date,Description,Amount,Dr/Cr', ['a,500.00,DR', 'b,600.00,CR'])
  await layout(b, marked, 'none', undefined, { a: -50000, b: 60000 }, 'marked')
  await layout(b, marked, 'person', { deposit: 'Amount' }, /column "Dr\/Cr" says money out/, 'deposit only')
  const ba = (await createBankAccount(b.admin, { bankName: 'State Bank', accountNumber: '5550001112', ifsc: 'SBIN0001234' })) as { id: string }
  await setMapping(b.staff, { bankAccountId: ba.id, date: 'Date', description: 'Description', deposit: 'Amount' })
  const done = (await importStatement(b.staff, { bankAccountId: ba.id, file: upload(csvOf('Date,Description,Amount', ['a,500.00'])) })) as { notice: string }
  assert.match(done.notice, /Every amount was read as money in/)
})

test('a lone minus in the withdrawal column is not money out (NEW-1864)', async () => {
  const b = await books()
  const H = 'Date,Description,Withdrawal,Deposit'
  for (const rows of [['a,-500.00,', 'z,,1.00'], ['a,-500.00,', 'y,5.00 Dr,', 'z,,1.00'], ['a,-500.00,', 'y,-5.00,', 'x,abc,', 'z,,1.00']]) {
    const r = await imported(b, csvOf(H, rows))
    assert.equal(r.lines.a, undefined, rows.join())
    assert.ok(r.skipped.some((s) => s.row === 2), rows.join())
  }
})

test('the balance refuses a file whose sides contradict it (R2)', async () => {
  const b = await books()
  const H = 'Date,Description,Withdrawal,Deposit,Balance'
  const swapped = { withdrawal: 'Deposit', deposit: 'Withdrawal', balance: 'Balance' }
  const oldest = csvOf(H, ['a,500.00,,9500.00', 'b,,600.00,10100.00'])
  const newest = [H, '02/10/2026,b,,600.00,10100.00', '01/10/2026,a,500.00,,9500.00'].join('\n')
  const sameDay = [H, '01/10/2026,a,500.00,,9500.00', '01/10/2026,b,300.00,,9200.00', '01/10/2026,c,200.00,,9000.00'].join('\n')
  const sameDayNewest = [H, '01/10/2026,c,200.00,,9000.00', '01/10/2026,b,300.00,,9200.00', '01/10/2026,a,500.00,,9500.00'].join('\n')
  for (const csv of [oldest, newest, sameDay, sameDayNewest]) await layout(b, csv, 'person', swapped, /Row \d: the balance/, csv)
  await layout(b, newest, 'none', undefined, { a: -50000, b: 60000 }, 'newest first')
  for (const csv of [sameDay, sameDayNewest]) await layout(b, csv, 'none', undefined, { a: -50000, b: -30000, c: -20000 }, 'same day')
  // A signed column of a card: purchases bare, refunds with a minus.
  await layout(b, csvOf('Date,Description,Amount,Balance', ['a,-50.00,950.00', 'b,500.00,450.00']), 'none', undefined, /Row 3: the balance goes from 950.00 to 450.00/, 'card')
  // An overdrawn balance carries its own mark.
  await layout(b, csvOf(H + ',Dr/Cr', ['a,500.00,,500.00,DR', 'b,300.00,,800.00,DR']), 'none', undefined, { a: -50000, b: -30000 }, 'overdrawn')
  // Owed shown as a plain figure: the person empties Balance.
  const owed = csvOf(H, ['a,500.00,,500.00', 'b,300.00,,800.00'])
  await layout(b, owed, 'none', undefined, /leave Balance empty/, 'owed')
  await layout(b, owed, 'person', { withdrawal: 'Withdrawal', deposit: 'Deposit' }, { a: -50000, b: -30000 }, 'owed')
  // A row left out in the middle still anchors the next one.
  await layout(b, csvOf(H, ['a,,100.00,1100.00', 'x,abc,,900.00', 'c,50.00,,850.00']), 'none', undefined, { a: 10000, c: -5000 }, 'gap')
  await layout(b, csvOf(H, ['a,,100.00,1100.00', 'x,abc,,900.00', 'c,,50.00,850.00']), 'none', undefined, /Row 4: the balance/, 'gap')
})

test('a guess is not saved, and the refusal uses the words of the page (NEW-1866)', async () => {
  const b = await books()
  const ba = (await createBankAccount(b.admin, { bankName: 'State Bank', accountNumber: '5550001113', ifsc: 'SBIN0001234' })) as { id: string }
  await assert.rejects(importStatement(b.staff, { bankAccountId: ba.id, file: upload(csvOf('Date,Description,Amount', ['a,500.00'])) }),
    (e: Error) => /Date and Description/.test(e.message) && /"Dr Cr"/.test(e.message) && /Deposit.*Amount empty/.test(e.message))
  await importStatement(b.staff, { bankAccountId: ba.id, file: upload(csvOf('Date,Description,Amount', ['a,+500.00'])) })
  const [account] = await withTenant(b.id, (tx) => tx.select().from(bankAccounts).where(eq(bankAccounts.id, ba.id)))
  assert.equal(account!.csvMapping, null)
})

test('a reversed entry is not matched by itself to a corrected line (NEW-1865)', async () => {
  const b = await books()
  const charges = await withTenant(b.id, (tx) => accountFor(tx, b.id, 'purchase_expense'))
  const ba = (await createBankAccount(b.admin, { bankName: 'State Bank', accountNumber: '5550001114', ifsc: 'SBIN0001234' })) as { id: string }
  const today = new Date().toISOString().slice(0, 10)
  const put = async (row: string) => (await importStatement(b.staff, { bankAccountId: ba.id, file: upload('Date,Description,Withdrawal,Deposit\n' + today + ',' + row) })) as { id: string; matched: number }
  const wrong = await put('fee,,500.00')
  const [line] = await statementLines(b.staff, { bankAccountId: ba.id })
  const posted = (await postFromLine(b.staff, { lineId: line!.id, accountId: charges })) as { id: string }
  await unmatchLine(b.staff, { lineId: line!.id })
  await reverseEntry(b.admin, { entryId: posted.id, reason: 'wrong side' })
  await deleteStatement(b.staff, { statementId: wrong.id })
  assert.equal((await put('fee,500.00,')).matched, 0)
})

test('a stray figure under Dr/Cr, an empty Type column and two headings alike (R1)', async () => {
  const b = await books()
  // A shifted row and a footer figure are one row each, not a reason to refuse the file.
  for (const bad of ['02/10/2026,x,1,180.00,DR', ',Total,,500.00']) {
    const r = await imported(b, 'Date,Description,Amount,Dr/Cr\n01/10/2026,a,500.00,DR\n' + bad)
    assert.deepEqual(r.lines, { a: -50000 }, bad)
  }
  await layout(b, csvOf('Date,Type,Description,Amount,Dr/Cr', [',a,500.00,DR']), 'none', undefined, { a: -50000 }, 'empty Type')
  const twice = csvOf('Date,Description,Amount,Dr/Cr,Dr/Cr', ['a,500.00,DR,CR'])
  await layout(b, twice, 'none', undefined, /"Dr\/Cr" and "Dr\/Cr"/, 'alike')
  await layout(b, twice, 'person', { amount: 'Amount', drCr: 'Dr/Cr' }, /two columns are headed "Dr\/Cr"; rename/, 'alike')
})

// --- two saved mappings that can never be right, whoever saved them ------------------------

test('"Dr Cr" set to the balance’s own column is refused and emptied', async () => {
  const b = await books()
  const set = { amount: 'Amount', drCr: 'Dr/Cr', balance: 'Balance' }
  const H = 'Date,Description,Amount,Balance,Dr/Cr'
  for (const rows of [['a,500.00,900.00,CR'], ['a,500.00,900.00,CR', 'b,100.00,1000.00,CR'], ['a,500.00,900.00,CR', 'b,400.00,500.00,CR']]) {
    const ba = (await createBankAccount(b.admin, { bankName: 'State Bank', accountNumber: String(Math.floor(Math.random() * 1e9)).padStart(9, '1'), ifsc: 'SBIN0001234' })) as { id: string }
    await setMapping(b.staff, { bankAccountId: ba.id, date: 'Date', description: 'Description', ...set })
    await assert.rejects(importStatement(b.staff, { bankAccountId: ba.id, file: upload(csvOf(H, rows)) }), /column "Dr\/Cr" is the balance's own.*"Dr Cr".*Save column mapping/, rows.join())
    assert.equal((await statementLines(b.staff, { bankAccountId: ba.id })).length, 0)
    const [account] = await withTenant(b.id, (tx) => tx.select().from(bankAccounts).where(eq(bankAccounts.id, ba.id)))
    assert.deepEqual(account!.csvMapping, { date: 'Date', description: 'Description', amount: 'Amount', balance: 'Balance', dateOrder: 'dmy' })
  }
})

test('a column that names both sides is refused as Withdrawal or Deposit, and emptied', async () => {
  const b = await books()
  const h = 'Debit/Credit Amount'
  for (const key of ['withdrawal', 'deposit'] as const) {
    for (const rows of [['a,500.00'], ['a,500.00', 'b,600.00']]) {
      const ba = (await createBankAccount(b.admin, { bankName: 'State Bank', accountNumber: String(Math.floor(Math.random() * 1e9)).padStart(9, '1'), ifsc: 'SBIN0001234' })) as { id: string }
      await setMapping(b.staff, { bankAccountId: ba.id, date: 'Date', description: 'Description', [key]: h })
      await assert.rejects(importStatement(b.staff, { bankAccountId: ba.id, file: upload(csvOf('Date,Description,' + h, rows)) }), /column "Debit\/Credit Amount" names both.*set it as Amount.*Save column mapping/, key)
      assert.equal((await statementLines(b.staff, { bankAccountId: ba.id })).length, 0)
      // The wrong column goes; the rest of the form stays.
      const [account] = await withTenant(b.id, (tx) => tx.select().from(bankAccounts).where(eq(bankAccounts.id, ba.id)))
      assert.deepEqual(account!.csvMapping, { date: 'Date', description: 'Description', dateOrder: 'dmy' })
    }
  }
})

test('emptying a wrong column keeps the date order, also for the next guess (NEW-1908)', async () => {
  const b = await books()
  const ba = (await createBankAccount(b.admin, { bankName: 'State Bank', accountNumber: '5550001115', ifsc: 'SBIN0001234' })) as { id: string }
  await setMapping(b.staff, { bankAccountId: ba.id, date: 'Date', description: 'Description', withdrawal: 'Debit/Credit Amount', dateOrder: 'mdy' })
  await assert.rejects(importStatement(b.staff, { bankAccountId: ba.id, file: upload('Date,Description,Debit/Credit Amount\n03/04/2026,a,500.00') }), /names both/)
  const [account] = await withTenant(b.id, (tx) => tx.select().from(bankAccounts).where(eq(bankAccounts.id, ba.id)))
  assert.deepEqual(account!.csvMapping, { date: 'Date', description: 'Description', dateOrder: 'mdy' })
  await importStatement(b.staff, { bankAccountId: ba.id, file: upload('Date,Description,Amount\n03/04/2026,a,-500.00') })
  assert.equal((await statementLines(b.staff, { bankAccountId: ba.id }))[0]!.txnDate, '2026-03-04')
})

test('one amount column with no balance and no side mark is imported with a note to check (NEW-1905)', async () => {
  const b = await books()
  const card = /purchases and refunds are on the right side/
  for (const [csv, want] of [
    ['Date,Description,Amount\n01/10/2026,a,500.00\n02/10/2026,b,-50.00', true],
    ['Date,Description,Amount,Dr/Cr\n01/10/2026,a,500.00,DR', false],
    ['Date,Description,Amount,Balance\n01/10/2026,a,-500.00,900.00', false],
  ] as const) {
    const notes = (await imported(b, csv)).notes ?? []
    assert.equal(notes.some((n: string) => card.test(n)), want, csv)
  }
})

test('the balance refusal also says what to do when the file is right (NEW-1907)', async () => {
  const b = await books()
  const csv = 'Date,Description,Withdrawal,Deposit,Balance\n01/10/2026,a,500.00,,9500.00\n02/10/2026,b,600.00,,10100.00'
  await layout(b, csv, 'none', undefined, /If the file is right.*Balance empty.*import again.*closing balance/, 'right file')
})
