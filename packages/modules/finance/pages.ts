import { formatPaise } from '@campusos/money'
import { withTenant } from '@campusos/db'
import { param, type PluginPage } from '@campusos/module-framework'
import { accountingPages } from './screens/accounting'
import { reportPages } from './screens/reports'
import { homePages } from './screens/home'
import { setupPages } from './screens/setup'
import { sellingPages, paymentPages } from './screens/documents'
import { partyPages } from './screens/parties'
import { stockPages } from './screens/stock'
import { buyingPages } from './screens/buying'
import { assetPages } from './screens/assets'
import { bankPages } from './screens/bank'
import { aiProposalPages } from './screens/ai-proposals'
import { extraReportPages } from './screens/extra-reports'
import {
  budgetReport,
  entryLines,
  listAccounts,
  listEntries,
  listPeriods,
  localToday,
  periodChecklist,
  trialBalance,
  type Actor,
} from './api'

const OFFICE = ['institution_admin', 'super_admin', 'accounts_staff'] as const
const ADMIN = ['institution_admin', 'super_admin'] as const

const legacyPages: PluginPage[] = [
  {
    path: '/',
    title: 'Trial balance',
    menu: 'Trial balance',
    roles: [...OFFICE],
    async load(actor) {
      const tb = await trialBalance(actor as Actor, {})
      return {
        rows: tb.rows.map((r) => ({
          ...r,
          debit: r.debitPaise ? formatPaise(r.debitPaise) : '',
          credit: r.creditPaise ? formatPaise(r.creditPaise) : '',
          balance: formatPaise(r.balancePaise),
        })),
        totalDebit: formatPaise(tb.debitPaise),
        totalCredit: formatPaise(tb.creditPaise),
        difference: formatPaise(tb.differencePaise),
        outOfBalance: tb.differencePaise !== 0,
        // Each side of the books at a glance, in the order a balance sheet reads.
        byType: ['asset', 'liability', 'equity', 'income', 'expense']
          .map((type) => ({
            type: type[0]!.toUpperCase() + type.slice(1),
            balancePaise: Math.abs(
              tb.rows.filter((r) => r.type === type).reduce((n, r) => n + r.balancePaise, 0),
            ),
          }))
          .filter((t) => t.balancePaise !== 0),
      }
    },
    sections: (data) => [
      {
        kind: 'figures',
        figures: [
          { label: 'Total debits', value: data.totalDebit as string },
          { label: 'Total credits', value: data.totalCredit as string },
          {
            label: 'Difference',
            value: data.difference as string,
            tone: data.outOfBalance ? 'due' : 'clear',
          },
        ],
      },
      {
        kind: 'chart',
        title: 'Balances by kind of account',
        type: 'bar',
        rows: 'byType',
        x: 'type',
        unit: 'money',
        series: [{ key: 'balancePaise', label: 'Balance' }],
        empty: 'Nothing posted yet.',
      },
      ...(data.outOfBalance
        ? [
            {
              kind: 'note' as const,
              tone: 'danger' as const,
              text:
                'The two sides do not agree. Every entry is checked for balance at ' +
                'the moment it is written, so this is a defect in CampusOS rather ' +
                'than in your bookkeeping -- please report it.',
            },
          ]
        : []),
      {
        kind: 'table',
        title: 'Accounts',
        rows: 'rows',
        empty: 'Nothing posted yet.',
        columns: [
          { key: 'code', label: 'Code', kind: 'code' },
          { key: 'name', label: 'Account' },
          { key: 'type', label: 'Type' },
          { key: 'debit', label: 'Debits' },
          { key: 'credit', label: 'Credits' },
          { key: 'balance', label: 'Balance' },
        ],
      },
    ],
  },

  {
    path: '/journal',
    title: 'Journal',
    menu: 'Journal',
    roles: [...OFFICE],
    async load(actor, req) {
      const a = actor as Actor
      const wanted = param(req, 'entryId')
      const [posted, detail] = await Promise.all([
        listEntries(a),
        wanted ? entryLines(a, wanted) : Promise.resolve([]),
      ])
      return {
        entries: posted.map((e) => ({
          ...e,
          occurredAt: e.occurredAt.toISOString(),
          amount: formatPaise(Number(e.totalPaise)),
          reversal: !!e.reversalOf,
        })),
        detail: detail.map((l) => ({
          ...l,
          debit: l.debitPaise ? formatPaise(l.debitPaise) : '',
          credit: l.creditPaise ? formatPaise(l.creditPaise) : '',
        })),
        entryId: wanted ?? '',
      }
    },
    sections: (data) => [
      {
        kind: 'note',
        text:
          'Entries are never edited. A mistake is corrected by posting its ' +
          'reverse, so both the error and the correction stay on the record.',
      },
      {
        kind: 'table',
        title: 'Posted',
        rows: 'entries',
        empty: 'Nothing posted yet.',
        columns: [
          { key: 'occurredAt', label: 'When', kind: 'when' },
          { key: 'memo', label: 'Entry', href: '/m/finance/journal?entryId={id}' },
          { key: 'sourceModule', label: 'From', kind: 'code' },
          { key: 'amount', label: 'Amount' },
          { key: 'reversal', label: 'Reversal', alertWhen: 'reversal' },
        ],
      },
      ...(data.entryId
        ? [
            {
              kind: 'table' as const,
              title: 'Lines',
              rows: 'detail',
              empty: 'No lines.',
              columns: [
                { key: 'code', label: 'Code', kind: 'code' as const },
                { key: 'name', label: 'Account' },
                { key: 'costCenter', label: 'Cost centre' },
                { key: 'debit', label: 'Debit' },
                { key: 'credit', label: 'Credit' },
              ],
            },
          ]
        : []),
    ],
  },

  {
    path: '/accounts',
    title: 'Chart of accounts',
    menu: 'Accounts',
    roles: [...OFFICE],
    async load(actor) {
      const rows = await listAccounts(actor as Actor)
      return {
        accounts: rows.map((a) => ({
          ...a,
          archived: !!a.archivedAt,
          purpose: a.purpose ?? '',
        })),
      }
    },
    sections: () => [
      {
        kind: 'note',
        text:
          'A purpose is what fees and payroll ask for when they post -- they do ' +
          'not know your account numbers. Renumber and rename freely; move a ' +
          'purpose and the postings follow it.',
      },
      {
        kind: 'table',
        title: 'Accounts',
        rows: 'accounts',
        empty: 'No accounts yet.',
        columns: [
          { key: 'code', label: 'Code', kind: 'code' },
          { key: 'name', label: 'Account' },
          { key: 'type', label: 'Type' },
          { key: 'purpose', label: 'Used for', kind: 'code' },
          { key: 'archived', label: 'Closed', alertWhen: 'archived' },
        ],
      },
      {
        kind: 'form',
        title: 'Add an account',
        submit: 'Add',
        path: '/accounts',
        roles: [...ADMIN],
        fields: [
          { name: 'code', label: 'Code' },
          { name: 'name', label: 'Name' },
          {
            name: 'type',
            label: 'Type',
            kind: 'select',
            options: [
              { value: 'asset', label: 'Asset' },
              { value: 'liability', label: 'Liability' },
              { value: 'equity', label: 'Equity' },
              { value: 'income', label: 'Income' },
              { value: 'expense', label: 'Expense' },
            ],
          },
        ],
      },
    ],
  },

  {
    path: '/periods',
    title: 'Periods',
    menu: 'Periods',
    roles: [...ADMIN],
    async load(actor, req) {
      const rows = await listPeriods(actor as Actor, {})
      // The month to check: named in the query, else the month before this one in the institution's own zone.
      const today = await withTenant(actor.institutionId!, (tx) => localToday(tx, actor.institutionId!))
      const [ty, tm] = today.split('-').map(Number) as [number, number]
      const prev = tm === 1 ? { year: ty - 1, month: 12 } : { year: ty, month: tm - 1 }
      const year = Number(param(req, 'year') || prev.year)
      const month = Number(param(req, 'month') || prev.month)
      const checklist = await periodChecklist(actor as Actor, { year, month })
      return {
        checkMonth: `${year}-${String(month).padStart(2, '0')}`,
        checks: checklist.checks.map((c) => ({ ...c, state: c.ok ? 'passed' : c.blocking ? 'failed' : 'pending' })),
        pending: rows
          .filter((p) => p.reopenRequestedAt)
          .map((p) => ({ month: `${p.year}-${String(p.month).padStart(2, '0')}`, requestedAt: p.reopenRequestedAt, reason: p.reopenRequestReason ?? '' })),
        periods: rows.map((p) => ({
          ...p,
          month: `${p.year}-${String(p.month).padStart(2, '0')}`,
          reopened: p.reopenedReason ?? '',
        })),
        thisMonth: today.slice(0, 7),
        closedCount: String(rows.filter((p) => p.status === 'closed').length),
      }
    },
    sections: (data) => [
      {
        kind: 'note',
        text: `A month with no row here is open, so nothing has to be created in advance. Closing one is what stops anything landing in it afterwards -- checked against the date an entry says it happened on, not the date it was typed, because backdating into a closed month is exactly what closing prevents. It is ${String(data.thisMonth)} now.`,
      },
      {
        kind: 'figures',
        figures: [{ label: 'Months closed', value: String(data.closedCount) }],
      },
      {
        kind: 'form',
        title: 'Check a month',
        submit: 'Check',
        path: '/periods',
        method: 'GET',
        fields: [
          { name: 'year', label: 'Year', kind: 'number', optional: true },
          { name: 'month', label: 'Month', kind: 'number', hint: '1-12', optional: true },
        ],
      },
      {
        kind: 'table',
        title: `Checklist for ${String(data.checkMonth)}`,
        rows: 'checks',
        fixedOrder: true,
        columns: [
          { key: 'label', label: 'Check' },
          { key: 'state', label: 'State', kind: 'status' },
          { key: 'detail', label: 'Detail' },
        ],
      },
      {
        kind: 'table',
        title: 'Reopen requests',
        rows: 'pending',
        empty: 'No reopening is waiting for a second administrator.',
        columns: [
          { key: 'month', label: 'Month', kind: 'code' },
          { key: 'requestedAt', label: 'Asked', kind: 'when' },
          { key: 'reason', label: 'Reason' },
        ],
      },
      {
        kind: 'table',
        rows: 'periods',
        empty: 'Nothing closed yet, so every month is open.',
        columns: [
          { key: 'month', label: 'Month', kind: 'code' },
          { key: 'status', label: 'Status', kind: 'status' },
          { key: 'closedAt', label: 'Closed', kind: 'when' },
          { key: 'reopened', label: 'Reopened because', alertWhen: 'reopened' },
        ],
      },
      {
        kind: 'form',
        title: 'Close a month',
        note: 'Refused before the month is over: a period closed while entries for it are still arriving is a period that gets reopened on Monday.',
        submit: 'Close',
        path: '/periods/close',
        fields: [
          { name: 'year', label: 'Year', kind: 'number' },
          { name: 'month', label: 'Month', kind: 'number', hint: '1-12' },
          { name: 'reason', label: 'Note', optional: true },
          { name: 'override', label: 'Close despite failed checks', kind: 'checkbox', optional: true },
          { name: 'overrideReason', label: 'Why', optional: true },
        ],
      },
      {
        kind: 'form',
        title: 'Open one again',
        note: 'A request until a second administrator confirms it with the same form. The reason stays on the row.',
        submit: 'Reopen',
        path: '/periods/reopen',
        fields: [
          { name: 'year', label: 'Year', kind: 'number' },
          { name: 'month', label: 'Month', kind: 'number' },
          { name: 'reason', label: 'Reason', hint: 'At least five characters' },
        ],
      },
    ],
  },

  {
    path: '/budgets',
    title: 'Budgets',
    menu: 'Budgets',
    roles: [...ADMIN],
    async load(actor, req) {
      const today = await withTenant(actor.institutionId!, (tx) => localToday(tx, actor.institutionId!))
      const year = Number(param(req, 'year') ?? today.slice(0, 4))
      const report = await budgetReport(actor as Actor, { year })
      const accounts = await listAccounts(actor as Actor)
      return {
        year: String(year),
        rows: report.rows,
        budgeted: formatPaise(report.budgetedPaise),
        spent: formatPaise(report.spentPaise),
        overspent: String(report.overspentCount),
        accountOptions: accounts
          .filter((a) => !a.archivedAt)
          .map((a) => ({ value: a.code, label: `${a.code} - ${a.name}` })),
      }
    },
    sections: (data) => [
      {
        kind: 'note',
        text: 'Spend is summed from the journal on the cost centre a line carries, so there is no second set of figures to keep in step. Departments reach it through payroll; anything else reaches it by putting a cost centre on the entry.',
      },
      {
        kind: 'figures',
        figures: [
          { label: `Budgeted ${String(data.year)}`, value: String(data.budgeted) },
          { label: 'Spent', value: String(data.spent) },
          {
            label: 'Over budget',
            value: String(data.overspent),
            tone: Number(data.overspent) > 0 ? 'due' : 'clear',
          },
        ],
      },
      {
        kind: 'table',
        rows: 'rows',
        empty: 'Nothing budgeted for this year.',
        columns: [
          { key: 'costCenter', label: 'Cost centre' },
          { key: 'accountCode', label: 'Account', kind: 'code' },
          { key: 'accountName', label: 'Name' },
          { key: 'budgetPaise', label: 'Budget', kind: 'money' },
          { key: 'actualPaise', label: 'Spent', kind: 'money' },
          { key: 'committedPaise', label: 'Committed', kind: 'money' },
          { key: 'availablePaise', label: 'Available', kind: 'money', alertWhen: 'overspent' },
          { key: 'hardLimit', label: 'Enforced', kind: 'bool' },
        ],
      },
      {
        kind: 'form',
        title: 'Set a budget',
        note: 'Enforced budgets refuse the entry that would pass them. Open purchase orders count against an enforced budget when they are submitted. Left off, an overspend is recorded and reported -- which is usually right, because books that refuse to record what happened are worse than an overspend somebody has to explain.',
        submit: 'Set',
        path: '/budgets',
        fields: [
          { name: 'year', label: 'Year', kind: 'number' },
          { name: 'costCenter', label: 'Cost centre', hint: 'As it appears on the journal line' },
          {
            name: 'accountCode',
            label: 'Account',
            kind: 'select',
            options: 'accountOptions',
          },
          { name: 'amountPaise', label: 'Budget', kind: 'money' },
          { name: 'hardLimit', label: 'Refuse entries past it', kind: 'checkbox', optional: true },
          { name: 'note', label: 'Note', optional: true },
        ],
      },
    ],
  },
]

/**
 * A page whose data call is refused (403: no storekeeper job, no officer appointment) shows that
 * as a note. The host only knows a thrown error as a 500.
 */
const refusedAsNote = (page: PluginPage): PluginPage => ({
  ...page,
  async load(actor, req) {
    try {
      return await page.load(actor, req)
    } catch (e) {
      if ((e as { status?: unknown })?.status === 403 && e instanceof Error) return { __refused: e.message }
      throw e
    }
  },
  sections: (data) => (typeof data.__refused === 'string' ? [{ kind: 'note', tone: 'warn', text: data.__refused }] : page.sections(data)),
})

export const pages: PluginPage[] = [...homePages, ...accountingPages, ...reportPages, ...setupPages, ...partyPages, ...sellingPages, ...paymentPages, ...stockPages, ...buyingPages, ...assetPages, ...bankPages, ...aiProposalPages, ...extraReportPages, ...legacyPages.filter(page => page.path !== '/' && page.path !== '/accounts')].map(refusedAsNote)
