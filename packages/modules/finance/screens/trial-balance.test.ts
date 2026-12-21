import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { like } from 'drizzle-orm'
import { authDb, institutions, users } from '@campusos/db'
import type { PluginSection } from '@campusos/module-framework'
import { createFund, generalLedger, listAccounts, postEntry, type Actor } from '../api'
import { pages } from '../pages'
import { balanceNote, ledgerColumn, localDay, periodPresets, withLedger } from './report-kit'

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
  assert.ok(note && note.kind === 'note' && /^Balanced/.test(note.text))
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
