import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { and, eq, like, sql } from 'drizzle-orm'
import { authDb, institutions, users, withTenant } from '@campusos/db'
import type { Role } from '@campusos/module-framework'
import {
  FinanceError,
  createParty,
  hsnSummary,
  loadIndiaPreset,
  makeReturn,
  makeReturnWithin,
  outstandingOf,
  saveDraftWithin,
  savePayment,
  savePaymentWithin,
  submitPaymentWithin,
  submitWithin,
  updateSettings,
  accountFor,
  createItem,
  createStockEntry,
  createWarehouse,
  stockEntryWithin,
  type Actor,
} from './api'
import { invoiceLines, invoices, taxTemplates } from './schema'

/**
 * The seam a point of sale needs (P2-24, F1 to F4): a caller-supplied number
 * with a snapshot guard, a credit note with the same, a receipt and a refund
 * inside the caller's transaction, and a line's HSN without a finance item.
 */

let n = 0
const SLUG = 'fin-seam-'

interface Books {
  id: string
  admin: Actor
  faculty: Actor
  other: Actor
  partyId: string
  templateId: string
}

async function books(): Promise<Books> {
  const tag = `${SLUG}${++n}`
  const [i] = await authDb
    .insert(institutions)
    .values({ slug: tag, name: 'Seam Cafe', allowedEmailDomains: [`${tag}.test`] })
    .returning({ id: institutions.id })
  const id = i!.id
  const people = await authDb
    .insert(users)
    .values([
      { email: `adm@${tag}.test`, institutionId: id, role: 'institution_admin', name: 'Adm' },
      { email: `fac@${tag}.test`, institutionId: id, role: 'faculty', name: 'Fac' },
      { email: `oth@${tag}.test`, institutionId: id, role: 'faculty', name: 'Oth' },
    ])
    .returning({ id: users.id })
  const who = (at: number, role: Role): Actor => ({ id: people[at]!.id, email: `${at}@${tag}.test`, role, institutionId: id })
  const admin = who(0, 'institution_admin')
  await loadIndiaPreset(admin)
  await updateSettings(admin, { gstin: '29AABCU9603R1ZM', stateCode: '29' })
  const party = await createParty(admin, { code: `W${n}`, name: 'Walk-in', isCustomer: true, stateCode: '29' })
  const templateId = await withTenant(id, async (tx) => {
    const rows = await tx.select().from(taxTemplates).where(eq(taxTemplates.name, 'GST 5%'))
    return rows[0]!.id
  })
  return { id, admin, faculty: who(1, 'faculty'), other: who(2, 'faculty'), partyId: (party as { id: string }).id, templateId }
}

after(async () => {
  await authDb.delete(institutions).where(like(institutions.slug, `${SLUG}%`))
})

const code = (e: unknown) => (e as FinanceError).code

async function draft(b: Books, tx: Parameters<Parameters<typeof withTenant>[1]>[0], hsnSac?: string) {
  return saveDraftWithin(tx, b.id, b.admin.id, {
    kind: 'sales',
    partyId: b.partyId,
    placeOfSupply: '29',
    sourceModule: 'pos',
    sourceRef: `bill:${Math.random()}`,
    lines: [{ description: 'Tea #1', hsnSac: hsnSac ?? null, qtyMilli: 1000, rateFc: 10000, taxTemplateId: b.templateId }],
  })
}

const counterOf = (b: Books) =>
  withTenant(b.id, async (tx) => Number(((await tx.execute(sql`select coalesce(sum(last_value),0)::int as c from finance_series_counters where institution_id = ${b.id} and doc_type like 'sales%'`)).rows[0] as { c: number }).c))

test('an invoice submitted with an external number keeps it', async () => {
  const b = await books()
  const before = await counterOf(b)
  const r = await withTenant(b.id, async (tx) => {
    const id = await draft(b, tx)
    const out = await submitWithin(tx, b.admin, id, false, { number: 'PSA-2627-000001' })
    const [row] = await tx.select().from(invoices).where(eq(invoices.id, id))
    return { out, row }
  })
  assert.equal(r.out.number, 'PSA-2627-000001')
  assert.equal(r.row!.number, 'PSA-2627-000001')
  assert.equal(await counterOf(b), before)
})

test('the snapshot guard refuses a different total and writes nothing', async () => {
  const b = await books()
  const entries = () => withTenant(b.id, async (tx) => Number(((await tx.execute(sql`select count(*)::int as c from finance_journal_entries`)).rows[0] as { c: number }).c))
  const before = await entries()
  let id = ''
  await assert.rejects(
    withTenant(b.id, async (tx) => {
      id = await draft(b, tx)
      await submitWithin(tx, b.admin, id, false, { number: 'PSA-2627-000002', expect: { totalPaise: 1, taxPaise: 1 } })
    }),
    (e) => code(e) === 'snapshot_mismatch',
  )
  assert.equal(await entries(), before)
})

test('a bad number is refused', async () => {
  const b = await books()
  await assert.rejects(
    withTenant(b.id, async (tx) => {
      const id = await draft(b, tx)
      await submitWithin(tx, b.admin, id, false, { number: 'a b' })
    }),
    (e) => code(e) === 'bad_number',
  )
})

test('a credit note takes an external number and the guard', async () => {
  const b = await books()
  const ok = await withTenant(b.id, async (tx) => {
    const id = await draft(b, tx)
    await submitWithin(tx, b.admin, id, false, { number: 'PSA-2627-000003', expect: { totalPaise: 10500, taxPaise: 500 } })
    const out = await makeReturnWithin(tx, b.admin, { invoiceId: id, submit: true, lines: [], memo: undefined }, {
      number: 'PSAC-2627-000001',
      expect: { totalPaise: 10500, taxPaise: 500 },
      sourceModule: 'pos',
      sourceRef: 'credit:x',
    })
    const [ret] = await tx.select().from(invoices).where(eq(invoices.id, (out as { id: string }).id))
    return { out, ret }
  })
  assert.equal((ok.out as { number: string }).number, 'PSAC-2627-000001')
  assert.equal(ok.ret!.sourceModule, 'pos')
  assert.equal(ok.ret!.sourceRef, 'credit:x')
  await assert.rejects(
    withTenant(b.id, async (tx) => {
      const id = await draft(b, tx)
      await submitWithin(tx, b.admin, id, false, { number: 'PSA-2627-000004' })
      await makeReturnWithin(tx, b.admin, { invoiceId: id, submit: true, lines: [], memo: undefined }, { number: 'PSAC-2627-000002', expect: { totalPaise: 1, taxPaise: 1 } })
    }),
    (e) => code(e) === 'snapshot_mismatch',
  )
})

test('a receipt can be saved and submitted by a non-office actor', async () => {
  const b = await books()
  const left = await withTenant(b.id, async (tx) => {
    const id = await draft(b, tx)
    await submitWithin(tx, b.admin, id, false, { number: 'PSA-2627-000005' })
    const cash = await accountFor(tx, b.id, 'cash')
    await savePaymentWithin(tx, b.faculty, {
      kind: 'receive',
      partyId: b.partyId,
      accountId: cash,
      amount: '105.00',
      mode: 'cash',
      allocations: [{ invoiceId: id, amount: '105.00' }],
      submit: true,
    } as never)
    return outstandingOf(tx, id)
  })
  assert.equal(left.paise, 0)
})

test('a refund created by one user and submitted by another posts; by the same user it is refused', async () => {
  const b = await books()
  await withTenant(b.id, async (tx) => {
    const id = await draft(b, tx)
    await submitWithin(tx, b.admin, id, false, { number: 'PSA-2627-000006' })
    const cash = await accountFor(tx, b.id, 'cash')
    const made = await savePaymentWithin(tx, b.faculty, {
      kind: 'pay',
      side: 'receivable',
      partyId: b.partyId,
      accountId: cash,
      amount: '10.00',
      mode: 'cash',
      allocations: [],
      submit: false,
    } as never)
    const payId = (made as { id: string }).id
    await assert.rejects(
      tx.transaction((sp) => submitPaymentWithin(sp, b.faculty, payId)),
      (e) => code(e) === 'separation_of_duties',
    )
    const ok = await submitPaymentWithin(tx, b.other, payId)
    assert.ok(ok)
  })
})

test('existing entry points behave as before', async () => {
  const b = await books()
  await assert.rejects(makeReturn(b.faculty, { invoiceId: '00000000-0000-4000-8000-000000000000' }), (e) => code(e) === 'forbidden')
  await assert.rejects(
    savePayment(b.faculty, { kind: 'receive', partyId: b.partyId, accountId: '00000000-0000-4000-8000-000000000000', amount: '1' }),
    (e) => code(e) === 'forbidden',
  )
})

test('a line with no item keeps its HSN through submit and return', async () => {
  const b = await books()
  const out = await withTenant(b.id, async (tx) => {
    const id = await draft(b, tx, '9963')
    await submitWithin(tx, b.admin, id, false, { number: 'PSA-2627-000007' })
    const [line] = await tx.select().from(invoiceLines).where(eq(invoiceLines.invoiceId, id))
    const today = new Date().toISOString().slice(0, 10)
    const summary = await hsnSummary(tx, 'sales', '2000-01-01', '2999-12-31')
    const ret = await makeReturnWithin(tx, b.admin, { invoiceId: id, submit: true, lines: [], memo: undefined }, { number: 'PSAC-2627-000003' })
    const [rline] = await tx.select().from(invoiceLines).where(eq(invoiceLines.invoiceId, (ret as { id: string }).id))
    void today
    return { line, summary, rline }
  })
  assert.equal(out.line!.hsnSac, '9963')
  assert.ok(out.summary.some((r: { hsnSac?: string; hsn?: string }) => (r.hsnSac ?? r.hsn) === '9963'))
  assert.ok(!out.summary.some((r: { hsnSac?: string; hsn?: string }) => (r.hsnSac ?? r.hsn) === '(none)'))
  assert.equal(out.rline!.hsnSac, '9963')
  void and
})

// F5 (P2-24c): the till writes off ingredients in its own transaction, with no storekeeper appointment.
async function stores() {
  const b = await books()
  const item = ((await createItem(b.admin, { code: 'RICE', name: 'Rice', uom: 'Kg', valuation: 'moving_average' })) as { id: string }).id
  const warehouse = ((await createWarehouse(b.admin, { code: 'KIT', name: 'Kitchen store' })) as { id: string }).id
  await createStockEntry(b.admin, { kind: 'receipt', lines: [{ itemId: item, qty: '10', rate: '50', toWarehouseId: warehouse }], submit: true })
  const held = () => withTenant(b.id, async (tx) => Number(((await tx.execute(sql`select qty_milli as q from finance_stock_bins where item_id = ${item} and warehouse_id = ${warehouse}`)).rows[0] as { q: number }).q))
  const issue = { kind: 'issue' as const, memo: 'POS consumption X', lines: [{ itemId: item, qty: '1.5', fromWarehouseId: warehouse }] }
  return { ...b, item, warehouse, held, issue }
}

test('stockEntryWithin issues stock for a non-storekeeper in the caller\'s transaction', async () => {
  const s = await stores()
  const made = await withTenant(s.id, (tx) => stockEntryWithin(tx, s.faculty, s.issue, { trustedStores: true }))
  assert.equal(await s.held(), 8500)
  const r = await withTenant(s.id, async (tx) => (await tx.execute(sql`select sum(l.debit_paise)::int as d, sum(l.credit_paise)::int as c from finance_journal_lines l
    join finance_journal_entries e on e.id = l.entry_id where e.source_ref = ${'stock_entry:' + made.id}`)).rows[0] as { d: number; c: number })
  assert.deepEqual(r, { d: 7500, c: 7500 })
})

test('stockEntryWithin rolls back with the caller', async () => {
  const s = await stores()
  await assert.rejects(withTenant(s.id, async (tx) => {
    await stockEntryWithin(tx, s.faculty, s.issue, { trustedStores: true })
    throw new Error('later')
  }), /later/)
  assert.equal(await s.held(), 10000)
})

test('only the seam skips the storekeeper check', async () => {
  const s = await stores()
  await assert.rejects(createStockEntry(s.faculty, { ...s.issue, submit: true }), (e) => (e as FinanceError).status === 403)
  assert.equal(await s.held(), 10000)
})

test('a receipt through the seam credits stock adjustments unless the items\' expense accounts are asked for (NEW-1454)', async () => {
  const s = await stores()
  const receipt = { kind: 'receipt' as const, memo: 'POS restock X', lines: [{ itemId: s.item, qty: '1', rate: '50', toWarehouseId: s.warehouse }] }
  const credited = async (itemExpense?: boolean) => {
    const made = await withTenant(s.id, (tx) => stockEntryWithin(tx, s.faculty, receipt, { trustedStores: true, itemExpense }))
    return withTenant(s.id, async (tx) => (await tx.execute(sql`select a.code, l.credit_paise::int as c from finance_journal_lines l join finance_journal_entries e on e.id = l.entry_id
      join finance_accounts a on a.id = l.account_id where e.source_ref = ${'stock_entry:' + made.id} and l.credit_paise > 0`)).rows)
  }
  assert.deepEqual(await credited(), [{ code: '5420', c: 5000 }])
  assert.deepEqual(await credited(true), [{ code: '5400', c: 5000 }])
})
