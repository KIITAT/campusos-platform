import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { PluginForm } from '@campusos/module-framework'
import { pages } from './pages'
import { archiveAccountSchema } from './api/schemas'

const data = { office: true, admin: true, query: {}, from: '2026-10-01', to: '2026-10-05', on: '2026-10-05',
  accounts: [], years: [], settings: { fiscalYearStartMonth: 4 }, today: '2026-10-05', rows: [], income: [], expense: [], assets: [], liabilities: [], funds: [],
  operating: { heads: [], netPaise: 0 }, investing: { heads: [], netPaise: 0 }, financing: { heads: [], netPaise: 0 },
  totals: { debitPaise: 0, creditPaise: 0, closingDebitPaise: 0, closingCreditPaise: 0 }, report: null, counts: {}, months: [], compare: false,
}
const screen = (path: string) => {
  const page = pages.find(candidate => candidate.path === path)
  assert.ok(page, path)
  return page
}

test('finance exposes accounting setup and six report screens while retaining existing operations', () => {
  for (const path of ['/', '/accounts', '/journal', '/periods', '/budgets', '/settings', '/reports', '/reports/trial-balance', '/reports/income-expenditure', '/reports/balance-sheet', '/reports/cash', '/reports/general-ledger', '/reports/day-book']) screen(path)
  assert.equal(new Set(pages.map(page => page.path)).size, pages.length)
  assert.ok(screen('/').title !== 'Trial balance')
})

test('finance workspace links only to declared pages that its accounts reader can open', () => {
  for (const section of screen('/').sections({ ...data, admin: false })) {
    const links = section.kind === 'shortcuts' ? section.items : section.kind === 'figures' ? section.figures : []
    for (const link of links) {
      if (!link.href) continue
      const path = new URL(link.href, 'https://college.test').pathname.replace('/m/finance', '') || '/'
      assert.ok(screen(path).roles.includes('accounts_staff'), link.href)
    }
  }
})

test('chart editing and fiscal-year actions retain administrator-only roles', () => {
  const chart = screen('/accounts').sections(data)
  const tree = chart.find(section => section.kind === 'table')
  assert.ok(tree?.kind === 'table' && tree.fixedOrder && tree.emphasis === 'isGroup')
  assert.equal(tree.columns[0]?.indent, 'depth')
  const forms = [...chart, ...screen('/settings').sections(data)].filter((section): section is PluginForm => section.kind === 'form' && section.method !== 'GET')
  for (const form of forms) assert.deepEqual(form.roles?.slice().sort(), ['institution_admin', 'super_admin'])
  for (const path of ['/accounts', '/accounts/update', '/accounts/archive', '/settings', '/fiscal-years/close', '/fiscal-years/reopen']) assert.ok(forms.some(form => form.path === path), path)
})

test('reports submit filters to their own pages and keep accounting row order', () => {
  for (const path of ['/reports/trial-balance', '/reports/income-expenditure', '/reports/balance-sheet', '/reports/cash', '/reports/general-ledger', '/reports/day-book']) {
    const sections = screen(path).sections(data)
    assert.ok(sections.some(section => section.kind === 'form' && section.method === 'GET' && section.path === path), path)
    for (const section of sections) if (section.kind === 'table') assert.equal(section.fixedOrder, true)
  }
  assert.ok(screen('/reports/general-ledger').sections(data).some(section => section.kind === 'note' && /account/i.test(section.text)))
})

test('account archive accepts the host checkbox strings and preserves false', () => {
  const accountId = '10000000-0000-4000-8000-000000000001'
  assert.equal(archiveAccountSchema.parse({ accountId, archived: 'true' }).archived, true)
  assert.equal(archiveAccountSchema.parse({ accountId, archived: 'false' }).archived, false)
})

const kinds = (path: string, extra: Record<string, unknown>) => screen(path).sections({ ...data, ...extra })
const forms = (path: string, extra: Record<string, unknown>) => kinds(path, extra).filter((s): s is PluginForm => s.kind === 'form').map((s) => s.title)
const notes = (path: string, extra: Record<string, unknown>) => kinds(path, extra).flatMap((s) => (s.kind === 'note' ? [s.text] : []))

test('the proposals page says why it is off, and keeps earlier proposals listed', () => {
  const state = (ready: boolean, enabled: boolean) => ({ state: { ready, enabled }, proposals: [], runs: [] })
  assert.match(notes('/ai-proposals', state(false, false))[0]!, /database login is not set up/)
  assert.match(notes('/ai-proposals', state(true, false))[0]!, /switched off.*refused, but not approved/)
  assert.deepEqual(forms('/ai-proposals', state(false, false)), [])
  assert.deepEqual(forms('/ai-proposals', state(true, false)), ['Switch on'])
  assert.deepEqual(forms('/ai-proposals', state(true, true)), ['Look for matches now', 'Switch off'])
  for (const s of [state(false, false), state(true, false)]) assert.ok(kinds('/ai-proposals', s).some((x) => x.kind === 'table' && x.rows === 'proposals'))
})

test('only someone who may decide sees the buttons, and approve only while the agent is on', () => {
  const document = (mayDecide: boolean, enabled: boolean) => ({ document: { id: '10000000-0000-4000-8000-000000000001', status: 'waiting', step: 1, mayDecide, enabled }, lines: [], decisions: [] })
  assert.deepEqual(forms('/ai-proposal', document(false, true)), [])
  assert.deepEqual(forms('/ai-proposal', document(true, true)), ['Approve and match', 'Refuse'])
  assert.deepEqual(forms('/ai-proposal', document(true, false)), ['Refuse'])
})
