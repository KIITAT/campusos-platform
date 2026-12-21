import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { like } from 'drizzle-orm'
import { authDb, institutions, users, withTenant } from '@campusos/db'
import type { PluginSection } from '@campusos/module-framework'
import { FinanceError, accountFor, createCostCenter, createFund, createParty, generalLedger, listAccounts, postEntry, saveInvoice, trialBalanceReport, type Actor } from '../api'
import { fiscalYears } from '../schema'
import { plugin } from '../plugin'
import { pages } from '../pages'
import { balanceNote, ledgerColumn, localDay, periodPresets, presetLinks, withLedger } from './report-kit'

const SLUG = 'fin-tb-'
let n = 0
async function books() {
  const slug = `${SLUG}${++n}-${Date.now()}`
  const [i] = await authDb.insert(institutions).values({ slug, name: 'TB College', allowedEmailDomains: [`${slug}.test`] }).returning({ id: institutions.id })
  const [u] = await authDb.insert(users).values({ email: `acc@${slug}.test`, institutionId: i!.id, role: 'accounts_staff', name: 'Clerk' }).returning({ id: users.id })
  const staff: Actor = { id: u!.id, email: `acc@${slug}.test`, role: 'accounts_staff', institutionId: i!.id }
  const [admin] = await authDb.insert(users).values({ email: `adm@${slug}.test`, institutionId: i!.id, role: 'institution_admin', name: 'Adm' }).returning({ id: users.id })
  await listAccounts(staff)
  return { staff, admin: { id: admin!.id, email: `adm@${slug}.test`, role: 'institution_admin', institutionId: i!.id } as Actor }
}
after(async () => { await authDb.delete(institutions).where(like(institutions.slug, `${SLUG}%`)) })

const spans = (today: string, month = 4) => Object.fromEntries(periodPresets(today, month).map(p => [p.label, `${p.from}..${p.to}`]))

test('presets: this month, last month, this quarter and the financial year, April to March', () => {
  assert.deepEqual(periodPresets('2026-10-15', 4).map(p => p.label), ['This month', 'Last month', 'This quarter', 'This financial year', 'Last financial year'])
  assert.deepEqual(spans('2026-10-15'), {
    'This month': '2026-10-01..2026-10-15', 'Last month': '2026-09-01..2026-09-30', 'This quarter': '2026-10-01..2026-10-15',
    'This financial year': '2026-04-01..2026-10-15', 'Last financial year': '2025-04-01..2026-03-31',
  })
})

test('presets at the financial-year edges', () => {
  // 31 March is the last day of FY 2025-26; its quarter is January to March.
  assert.deepEqual(spans('2026-03-31'), {
    'This month': '2026-03-01..2026-03-31', 'Last month': '2026-02-01..2026-02-28', 'This quarter': '2026-01-01..2026-03-31',
    'This financial year': '2025-04-01..2026-03-31', 'Last financial year': '2024-04-01..2025-03-31',
  })
  // 1 April starts FY 2026-27 and its first quarter; last month is March of the old year.
  assert.deepEqual(spans('2026-04-01'), {
    'This month': '2026-04-01..2026-04-01', 'Last month': '2026-03-01..2026-03-31', 'This quarter': '2026-04-01..2026-04-01',
    'This financial year': '2026-04-01..2026-04-01', 'Last financial year': '2025-04-01..2026-03-31',
  })
})

test('presets in January: last month is December, last financial year is two Aprils back', () => {
  assert.deepEqual(spans('2027-01-10'), {
    'This month': '2027-01-01..2027-01-10', 'Last month': '2026-12-01..2026-12-31', 'This quarter': '2027-01-01..2027-01-10',
    'This financial year': '2026-04-01..2027-01-10', 'Last financial year': '2025-04-01..2026-03-31',
  })
})

test('the day is read in the institution time zone: IST midnight starts the new financial year', () => {
  assert.equal(localDay('Asia/Kolkata', new Date('2026-03-31T18:29:59Z')), '2026-03-31')
  assert.equal(localDay('Asia/Kolkata', new Date('2026-03-31T18:30:00Z')), '2026-04-01')
  assert.equal(periodPresets(localDay('Asia/Kolkata', new Date('2026-03-31T18:30:00Z')), 4)[3]!.from, '2026-04-01')
  assert.equal(periodPresets(localDay('Asia/Kolkata', new Date('2026-03-31T18:29:59Z')), 4)[3]!.from, '2025-04-01')
})

test('presets follow a January financial year too, and leap February', () => {
  assert.deepEqual(spans('2024-03-05', 1), {
    'This month': '2024-03-01..2024-03-05', 'Last month': '2024-02-01..2024-02-29', 'This quarter': '2024-01-01..2024-03-05',
    'This financial year': '2024-01-01..2024-03-05', 'Last financial year': '2023-01-01..2023-12-31',
  })
})

test('the balanced note compares integer paise for the period and for closing', () => {
  const totals = { openingDebitPaise: 0, openingCreditPaise: 0, debitPaise: 10_000, creditPaise: 10_000, closingDebitPaise: 5_000, closingCreditPaise: 5_000 }
  const ok = balanceNote(totals)
  assert.equal(ok.kind, 'note')
  assert.notEqual(ok.tone, 'warn')
  assert.match(ok.text, /^Balanced/)
  const period = balanceNote({ ...totals, debitPaise: 10_001 })
  assert.equal(period.tone, 'warn')
  assert.match(period.text, /Out of balance by ₹0\.01/)
  assert.match(balanceNote({ ...totals, closingCreditPaise: 7_550 }).text, /Out of balance by ₹25\.50/)
})

test('an account row links to the ledger with the period, fund and cost centre; a group row has none', () => {
  const data = { from: '2026-04-01', to: '2026-10-15', on: '', query: { fundId: 'F-1', costCenter: 'CC 1' } }
  const column = ledgerColumn(data)
  const href = new URL(column.href!.replace('{id}', 'A-1'), 'https://x.test')
  assert.equal(href.pathname, '/m/finance/reports/general-ledger')
  assert.deepEqual(Object.fromEntries(href.searchParams), { accountId: 'A-1', from: '2026-04-01', to: '2026-10-15', fundId: 'F-1', costCenter: 'CC 1' })
  const bare = new URL(ledgerColumn({ ...data, query: {} }).href!.replace('{id}', 'A-1'), 'https://x.test')
  assert.deepEqual([...bare.searchParams.keys()].sort(), ['accountId', 'from', 'to'])
  assert.deepEqual(withLedger([{ isGroup: true }, { isGroup: false }]).map(r => r.ledgerLabel), ['', 'View ledger'])
})

test('the trial balance page shows Balanced, presets that keep the filters, and a ledger that honours the fund', async () => {
  const b = await books()
  const fund = await createFund(b.admin, { code: 'GRANT', name: 'Grant', kind: 'restricted' })
  const post = (fundId: string | undefined, paise: number) => postEntry(b.admin, { memo: 'tb', sourceModule: 'manual', sourceRef: `tb:${++n}`, postingDate: '2026-10-05', lines: [{ purpose: 'cash', debitPaise: paise, fundId }, { purpose: 'fee_income', creditPaise: paise, fundId }] })
  await post(undefined, 10_000)
  await post(fund.id, 4_000)
  const page = pages.find(p => p.path === '/reports/trial-balance')!
  const query = new URLSearchParams({ from: '2026-10-01', to: '2026-10-31', fundId: fund.id })
  const data = await page.load(b.staff, new Request(`https://college.test/m/finance/reports/trial-balance?${query}`))
  const filtered = await page.load(b.staff, new Request(`https://college.test/m/finance/reports/trial-balance?${query}&costCenter=CC1`))
  const sections = page.sections(filtered) as PluginSection[]
  const note = (page.sections(data) as PluginSection[]).find(s => s.kind === 'note')
  assert.ok(note && note.kind === 'note' && /need not balance/.test(note.text), 'a fund view is not checked for balance')
  const plain = page.sections(data) as PluginSection[]
  assert.ok(plain.indexOf(note) < plain.findIndex(s => s.kind === 'table'), 'note above the table')
  const links = sections.find(s => s.kind === 'links' && s.links[0]?.label === 'This month')
  assert.ok(links && links.kind === 'links' && links.links.length === 5)
  assert.equal(links.title, 'Period')
  for (const link of links.links) {
    const p = new URL(link.href, 'https://x.test').searchParams
    assert.equal(p.get('fundId'), fund.id); assert.equal(p.get('costCenter'), 'CC1'); assert.ok(p.get('from') && p.get('to'))
  }
  const month = links.links.find(l => l.label === 'This month')!
  assert.equal(new URL(month.href, 'https://x.test').searchParams.get('from')!.slice(8), '01')
  // The fund filter reaches the general ledger: cash held in the fund is 4,000, not 14,000.
  const cash = (data.rows as { id: string; code: string }[]).find(r => r.code.startsWith('1') && !(r as { isGroup?: boolean }).isGroup)!
  const all = await generalLedger(b.staff, { accountId: cash.id, from: '2026-10-01', to: '2026-10-31' })
  const some = await generalLedger(b.staff, { accountId: cash.id, from: '2026-10-01', to: '2026-10-31', fundId: fund.id })
  assert.ok(all.closingPaise > some.closingPaise)
  assert.equal(some.closingPaise, 4_000)
})

const nowDay = (offset = 0) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10)
const csvRoute = plugin.routes.find(r => r.method === 'GET' && r.path === '/reports/export.csv')!
const glRoute = plugin.routes.find(r => r.method === 'GET' && r.path === '/reports/general-ledger')!
const req = (path: string, params: Record<string, string>) => new Request(`https://college.test/api/v1/modules/finance${path}?${new URLSearchParams(params)}`)

test('a fund view need not balance: an invoice with the fund on its income line only gives an info note, not a warning', async () => {
  const b = await books()
  const fund = await createFund(b.admin, { code: 'GRANT', name: 'Grant', kind: 'restricted' })
  const customer = await createParty(b.staff, { code: 'C1', name: 'Customer', isCustomer: true })
  const income = (await listAccounts(b.staff)).find(a => a.type === 'income' && !a.isGroup)!
  await saveInvoice(b.staff, { kind: 'sales', partyId: customer.id, postingDate: nowDay(), lines: [{ description: 'Fee', qty: '1', rate: '1000', accountId: income.id }], fundId: fund.id, submit: true })
  const page = pages.find(p => p.path === '/reports/trial-balance')!
  const noteOf = async (query: Record<string, string>) => (page.sections(await page.load(b.staff, new Request(`https://college.test/x?${new URLSearchParams({ from: nowDay(-1), to: nowDay(1), ...query })}`))) as PluginSection[]).find(s => s.kind === 'note')
  const whole = await noteOf({})
  assert.ok(whole && whole.kind === 'note' && whole.tone === 'info' && /^Balanced/.test(whole.text))
  const slice = await noteOf({ fundId: fund.id })
  assert.ok(slice && slice.kind === 'note')
  assert.equal(slice.tone, 'info')
  assert.match(slice.text, /need not balance/)
  const centre = await noteOf({ costCenter: 'CC1' })
  assert.ok(centre && centre.kind === 'note' && centre.tone === 'info' && /need not balance/.test(centre.text))
})

test('when two presets cover the same dates, only the first is current', () => {
  // On the first day of a quarter's first month, "this month" and "this quarter" are the same span.
  const data = { from: '2026-10-01', to: '2026-10-15', on: '', today: '2026-10-15', query: {}, settings: { fiscalYearStartMonth: 4 } }
  const links = (presetLinks('/reports/trial-balance', data) as Extract<PluginSection, { kind: 'links' }>).links
  assert.equal(links[0]!.href, links[2]!.href)
  assert.deepEqual(links.filter(l => l.active).map(l => l.label), ['This month'])
})

test('a bad fund or party id is a 400, not a 500', async () => {
  const b = await books()
  const refusedWith400 = (e: unknown) => e instanceof FinanceError && e.status === 400
  const cash = await withTenant(b.staff.institutionId!, tx => accountFor(tx, b.staff.institutionId!, 'cash'))
  await assert.rejects(trialBalanceReport(b.staff, { fundId: 'not-a-uuid' }), refusedWith400)
  await assert.rejects(generalLedger(b.staff, { accountId: cash, fundId: 'not-a-uuid' }), refusedWith400)
  await assert.rejects(generalLedger(b.staff, { accountId: cash, partyId: 'nope' }), refusedWith400)
  await assert.rejects(glRoute.handler(b.staff, req('/reports/general-ledger', { accountId: cash, fundId: 'x' })), refusedWith400)
  await assert.rejects(csvRoute.handler(b.staff, req('/reports/export.csv', { report: 'general-ledger', accountId: cash, partyId: 'x' })), refusedWith400)
  await assert.rejects(csvRoute.handler(b.staff, req('/reports/export.csv', { report: 'trial-balance', fundId: 'x' })), refusedWith400)
  // Other bad filters (a bad date) already refuse the page's load; a bad id does the same.
  const page = pages.find(p => p.path === '/reports/general-ledger')!
  await assert.rejects(page.load(b.staff, new Request('https://college.test/x?fundId=x')))
  await assert.rejects(page.load(b.staff, new Request('https://college.test/x?partyId=x')))
  // A blank select is "no filter", as a form sends it.
  await page.load(b.staff, new Request('https://college.test/x?fundId=&partyId=&costCenter='))
})

test('the CSV export passes party, cost centre and fund through to the ledger', async () => {
  const b = await books()
  const fund = await createFund(b.admin, { code: 'GRANT', name: 'Grant', kind: 'restricted' })
  await createCostCenter(b.admin, { code: 'CC1', name: 'Lab' })
  const [p1, p2] = (await Promise.all(['A', 'B'].map(code => createParty(b.staff, { code, name: `Party ${code}`, isCustomer: true })))) as unknown as [{ id: string }, { id: string }]
  const date = nowDay()
  const post = (extra: Record<string, unknown>, partyId?: string) => postEntry(b.admin, { memo: 'csv', sourceModule: 'manual', sourceRef: `csv:${++n}`, postingDate: date, lines: [{ purpose: 'cash', debitPaise: 100, ...extra, partyId }, { purpose: 'fee_income', creditPaise: 100 }] })
  await post({ fundId: fund.id }, p1.id)
  await post({ costCenter: 'CC1' }, p2.id)
  await post({})
  const cash = await withTenant(b.staff.institutionId!, tx => accountFor(tx, b.staff.institutionId!, 'cash'))
  const rows = async (extra: Record<string, string>) => {
    const res = (await csvRoute.handler(b.staff, req('/reports/export.csv', { report: 'general-ledger', accountId: cash, from: date, to: date, ...extra }))) as Response
    return (await res.text()).trim().split('\n').length - 1
  }
  assert.equal(await rows({}), 3)
  assert.equal(await rows({ fundId: fund.id }), 1)
  assert.equal(await rows({ costCenter: 'CC1' }), 1)
  assert.equal(await rows({ partyId: p2.id }), 1)
  assert.equal(await rows({ partyId: p1.id, fundId: fund.id }), 1)
  assert.equal(await rows({ partyId: p1.id, costCenter: 'CC1' }), 0)
})

test('financial-year presets use a year entered by hand', async () => {
  const b = await books()
  // A long first year and the short one before it, neither on the April to March grid.
  const years = [['Opening', nowDay(-600), nowDay(-301)], ['Long', nowDay(-300), nowDay(200)]] as const
  await withTenant(b.staff.institutionId!, tx => tx.insert(fiscalYears).values(years.map(([label, startsOn, endsOn]) => ({ institutionId: b.staff.institutionId!, label, startsOn, endsOn }))))
  const page = pages.find(p => p.path === '/reports/trial-balance')!
  const data = await page.load(b.staff, new Request('https://college.test/x'))
  const links = (page.sections(data) as PluginSection[]).find(s => s.kind === 'links' && s.links[0]?.label === 'This month')
  assert.ok(links && links.kind === 'links')
  const span = (label: string) => { const p = new URL(links.links.find(l => l.label === label)!.href, 'https://x.test').searchParams; return `${p.get('from')}..${p.get('to')}` }
  assert.equal(span('This financial year'), `${nowDay(-300)}..${data.today as string}`)
  assert.equal(span('Last financial year'), `${nowDay(-600)}..${nowDay(-301)}`)
  // With no hand-made year, the April to March grid still applies.
  assert.equal(periodPresets('2026-10-15', 4)[3]!.from, '2026-04-01')
})
